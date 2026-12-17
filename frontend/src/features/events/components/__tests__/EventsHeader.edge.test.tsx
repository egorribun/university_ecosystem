import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enEvents from "@/i18n/locales/en/events.json"
import type { EventCategory } from "@/features/events/categories"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"
import type { EventDateRange, EventSortMode, EventTabKey } from "../../types"

const popoverControl = vi.hoisted(() => ({ stubbed: false }))

type EventFilterPopoverModule = typeof import("@/components/events/EventFilterPopover")

vi.mock("@/components/events/EventFilterPopover", async (importOriginal) => {
  const actual = await importOriginal<EventFilterPopoverModule>()
  return {
    ...actual,
    useEventFilterPopover: (args: Parameters<typeof actual.useEventFilterPopover>[0]) => {
      if (popoverControl.stubbed) {
        return {
          isOpen: false,
          filtersActive: Boolean(args.dateRange || args.location.trim()),
          referenceProps: {},
          popoverNode: null,
        }
      }
      return actual.useEventFilterPopover(args)
    },
  }
})

import { EventsHeader } from "../EventsHeader"

function makeProps(
  overrides: Partial<{
    onAddClick: () => void
    isAdmin: boolean
    eventsCount: number | undefined
    eventsTotal: number | undefined
    searchQuery: string
    onSearchChange: (q: string) => void
    activeCategory: EventCategory | "all"
    onCategoryChange: (c: EventCategory | "all") => void
    sortMode: EventSortMode
    onSortChange: (s: EventSortMode) => void
    tab: EventTabKey
    onTabChange: (t: EventTabKey) => void
    dateRange: EventDateRange
    onDateRangeChange: (v: EventDateRange) => void
    locationFilter: string
    onLocationChange: (v: string) => void
  }> = {}
) {
  return {
    onAddClick: vi.fn(),
    isAdmin: false,
    eventsCount: 10,
    eventsTotal: 10,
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

beforeEach(() => {
  popoverControl.stubbed = false
})

afterEach(() => {
  popoverControl.stubbed = false
  cleanup()
  vi.restoreAllMocks()
})

describe("EventsHeader edge behavior", () => {
  it("lazily requests valid namespaces and renders translated header controls", () => {
    popoverControl.stubbed = true
    const requestedNamespaces: string[] = []
    const instance = createLazyI18n({ events: enEvents, common: enCommon }, { requestedNamespaces })

    render(
      <I18nextProvider i18n={instance}>
        <EventsHeader {...makeProps({ isAdmin: true, eventsCount: 4, eventsTotal: 10 })} />
      </I18nextProvider>
    )

    expect(screen.getByRole("heading", { level: 1, name: enEvents.pageTitle })).toBeInTheDocument()
    expect(screen.getByRole("tablist", { name: enEvents.pageTitle })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enEvents.actions.openCreate })).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: `${enEvents.sort.label}: ${enEvents.sort.newest}` })
    ).toBeInTheDocument()
    expect(requestedNamespaces).toContain("events")
    expect(requestedNamespaces).not.toContain("")
  })

  it("renders the active-filter indicator dot only when date or location filters are active", () => {
    const { rerender } = render(
      <EventsHeader {...makeProps({ dateRange: "", locationFilter: "" })} />
    )
    const filterButton = screen.getByRole("button", { name: enEvents.aria.openFilters })
    expect(filterButton.querySelector("span")).toBeNull()
    expect(filterButton.querySelector("svg")).not.toBeNull()

    rerender(<EventsHeader {...makeProps({ dateRange: "week", locationFilter: "" })} />)
    const activeDot = filterButton.querySelector("span")
    expect(activeDot).not.toBeNull()
    expect(activeDot).toHaveAttribute("aria-hidden", "true")

    rerender(<EventsHeader {...makeProps({ dateRange: "", locationFilter: "Auditorium" })} />)
    expect(filterButton.querySelector("span")).not.toBeNull()
  })

  it("exposes tab ids and aria-selected states for active, archive, and my tabs", () => {
    const { rerender } = render(<EventsHeader {...makeProps({ tab: "archive" })} />)

    const activeTab = screen.getByRole("tab", { name: enEvents.tabs.active })
    const archiveTab = screen.getByRole("tab", { name: enEvents.tabs.archive })
    const myTab = screen.getByRole("tab", { name: enEvents.tabs.my })

    expect(activeTab).toHaveAttribute("id", "events-tab-active")
    expect(archiveTab).toHaveAttribute("id", "events-tab-archive")
    expect(myTab).toHaveAttribute("id", "events-tab-my")

    expect(activeTab).toHaveAttribute("aria-selected", "false")
    expect(archiveTab).toHaveAttribute("aria-selected", "true")
    expect(myTab).toHaveAttribute("aria-selected", "false")

    rerender(<EventsHeader {...makeProps({ tab: "active" })} />)
    expect(activeTab).toHaveAttribute("aria-selected", "true")
    expect(archiveTab).toHaveAttribute("aria-selected", "false")
    expect(myTab).toHaveAttribute("aria-selected", "false")
  })

  it("navigates relative to the focused tab (including index 0), wraps left from first tab, and prevents default", () => {
    const onTabChange = vi.fn()
    const { rerender } = render(<EventsHeader {...makeProps({ tab: "active", onTabChange })} />)
    const tabs = screen.getAllByRole("tab")

    // Focused tab (index 1) differs from selected tab prop ("active", index 0).
    tabs[1]!.focus()
    const rightFromSecond = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(tabs[1]!, rightFromSecond)
    expect(rightFromSecond.defaultPrevented).toBe(true)
    expect(onTabChange).toHaveBeenLastCalledWith("my")
    expect(tabs[2]).toHaveFocus()

    // Left arrow from first tab (index 0) must wrap to the last tab ("my", index 2).
    tabs[0]!.focus()
    const wrapLeft = new KeyboardEvent("keydown", {
      key: "ArrowLeft",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(tabs[0]!, wrapLeft)
    expect(wrapLeft.defaultPrevented).toBe(true)
    expect(onTabChange).toHaveBeenLastCalledWith("my")
    expect(tabs[2]).toHaveFocus()

    // Focused tab is index 0 while selected tab prop is "archive" (index 1).
    rerender(<EventsHeader {...makeProps({ tab: "archive", onTabChange })} />)
    tabs[0]!.focus()
    const rightFromFirst = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(tabs[0]!, rightFromFirst)
    expect(rightFromFirst.defaultPrevented).toBe(true)
    expect(onTabChange).toHaveBeenLastCalledWith("archive")
    expect(tabs[1]).toHaveFocus()

    // Unrelated key does not prevent default.
    const enterKey = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    })
    fireEvent(tabs[1]!, enterKey)
    expect(enterKey.defaultPrevented).toBe(false)
  })

  it("marks only the selected category chip as active and current", () => {
    const { rerender } = render(<EventsHeader {...makeProps({ activeCategory: "all" })} />)
    const toolbar = screen.getByRole("toolbar", { name: enEvents.aria.categoryFilter })
    const allChip = within(toolbar).getByRole("button", { name: enEvents.categories.all })
    const lectureChip = within(toolbar).getByRole("button", { name: enEvents.categories.lecture })
    const seminarChip = within(toolbar).getByRole("button", { name: enEvents.categories.seminar })

    expect(allChip).toHaveAttribute("aria-current", "page")
    expect(allChip).toHaveAttribute("data-active", "true")
    expect(lectureChip).not.toHaveAttribute("aria-current")
    expect(lectureChip).not.toHaveAttribute("data-active")
    expect(seminarChip).not.toHaveAttribute("aria-current")
    expect(seminarChip).not.toHaveAttribute("data-active")

    rerender(<EventsHeader {...makeProps({ activeCategory: "lecture" })} />)

    expect(allChip).not.toHaveAttribute("aria-current")
    expect(allChip).not.toHaveAttribute("data-active")
    expect(lectureChip).toHaveAttribute("aria-current", "page")
    expect(lectureChip).toHaveAttribute("data-active", "true")
    expect(seminarChip).not.toHaveAttribute("aria-current")
    expect(seminarChip).not.toHaveAttribute("data-active")
  })
})
