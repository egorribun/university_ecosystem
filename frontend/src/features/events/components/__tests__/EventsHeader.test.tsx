import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { describe, expect, it, vi, beforeEach } from "vitest"
import { EventsHeader } from "../EventsHeader"
import i18n from "@/i18n/config"
import useMediaQuery from "@/hooks/useMediaQuery"
import { useSlidingIndicator } from "@/hooks/ui/useSlidingIndicator"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

vi.mock("@/hooks/useMediaQuery", () => ({ default: vi.fn(() => false) }))
vi.mock("@/hooks/ui/useSlidingIndicator", () => ({
  useSlidingIndicator: vi.fn(() => null),
}))

// Mock Framer Motion to avoid animation issues in jsdom
vi.mock("framer-motion", async () => {
  const actual = await vi.importActual("framer-motion")
  return {
    ...actual,
    useReducedMotion: () => true,
  }
})

describe("EventsHeader", () => {
  let intersectionCallback: IntersectionObserverCallback | undefined

  const defaultProps = {
    onAddClick: vi.fn(),
    isAdmin: false,
    eventsCount: 42,
    searchQuery: "",
    onSearchChange: vi.fn(),
    activeCategory: "all" as const,
    onCategoryChange: vi.fn(),
    sortMode: "newest" as const,
    onSortChange: vi.fn(),
    tab: "active" as const,
    onTabChange: vi.fn(),
    dateRange: "" as any,
    onDateRangeChange: vi.fn(),
    locationFilter: "",
    onLocationChange: vi.fn(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useMediaQuery).mockReturnValue(false)
    vi.mocked(useSlidingIndicator).mockReturnValue(null)

    // Mock IntersectionObserver
    class MockIntersectionObserver {
      readonly root = null
      readonly rootMargin = "0px"
      readonly scrollMargin = "0px"
      readonly thresholds: readonly number[] = []

      constructor(callback: IntersectionObserverCallback) {
        intersectionCallback = callback
      }

      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] {
        return []
      }
    }
    window.IntersectionObserver = MockIntersectionObserver
  })

  it("renders correctly", () => {
    render(<EventsHeader {...defaultProps} />)
    expect(screen.getByRole("heading", { name: /Events/i })).toBeInTheDocument()
    expect(screen.getByText("42")).toBeInTheDocument()
  })

  it("shows Add button only for admins", () => {
    const { rerender } = render(<EventsHeader {...defaultProps} isAdmin={false} />)
    expect(screen.queryByText(/\+ Add event/i)).not.toBeInTheDocument()

    rerender(<EventsHeader {...defaultProps} isAdmin={true} />)
    expect(screen.getByText(/\+ Add event/i)).toBeInTheDocument()
  })

  it("calls onAddClick when Add button is clicked", () => {
    render(<EventsHeader {...defaultProps} isAdmin={true} />)
    fireEvent.click(screen.getByText(/\+ Add event/i))
    expect(defaultProps.onAddClick).toHaveBeenCalledTimes(1)
  })

  it("calls onSearchChange when typing in search input", () => {
    render(<EventsHeader {...defaultProps} />)
    const input = screen.getByPlaceholderText(/Search events/i)
    fireEvent.change(input, { target: { value: "hackathon" } })
    expect(defaultProps.onSearchChange).toHaveBeenCalledWith("hackathon")
  })

  it("renders clear button when search is not empty and clears search", () => {
    const { rerender } = render(<EventsHeader {...defaultProps} />)
    expect(screen.queryByLabelText(/Clear search/i)).not.toBeInTheDocument()

    rerender(<EventsHeader {...defaultProps} searchQuery="test" />)
    const clearBtn = screen.getByLabelText(/Clear search/i)
    expect(clearBtn).toBeInTheDocument()
    expect(clearBtn).toHaveClass("size-11")

    fireEvent.click(clearBtn)
    expect(defaultProps.onSearchChange).toHaveBeenCalledWith("")
  })

  it("returns keyboard focus to the search field after clearing the query", async () => {
    function ControlledHeader() {
      const [searchQuery, setSearchQuery] = useState("orientation")
      return (
        <EventsHeader {...defaultProps} searchQuery={searchQuery} onSearchChange={setSearchQuery} />
      )
    }

    const user = userEvent.setup()
    render(<ControlledHeader />)
    const searchInput = screen.getByRole("textbox", { name: /Search events/i })
    const clearButton = screen.getByRole("button", { name: /Clear search/i })

    searchInput.focus()
    await user.tab()
    expect(clearButton).toHaveFocus()
    await user.keyboard("{Enter}")

    expect(searchInput).toHaveValue("")
    expect(clearButton).not.toBeInTheDocument()
    expect(searchInput).toHaveFocus()
  })

  it("calls onTabChange when a tab is clicked", () => {
    render(<EventsHeader {...defaultProps} />)
    fireEvent.click(screen.getByText(/Past events/i))
    expect(defaultProps.onTabChange).toHaveBeenCalledWith("archive")
  })

  it("centers the status tablist across the available width", () => {
    render(<EventsHeader {...defaultProps} />)

    expect(screen.getByRole("tablist")).toHaveClass("flex", "justify-center", "w-full")
    for (const tab of screen.getAllByRole("tab")) expect(tab).toHaveClass("min-h-11")
  })

  it.each([
    ["en", ["Current", "Past events", "My events"]],
    ["ru", ["Актуальные", "Прошедшие", "Мои мероприятия"]],
  ] as const)(
    "allows %s tab text to reflow inside the capsule without reducing targets",
    async (language, labels) => {
      await act(async () => {
        await i18n.changeLanguage(language)
      })
      render(<EventsHeader {...defaultProps} />)
      const tabs = screen.getAllByRole("tab")
      expect(tabs.map((tab) => tab.textContent)).toEqual(labels)
      const capsule = tabs[0]!.parentElement!
      expectBaseUtility(capsule, "max-width", "100%")
      for (const tab of tabs) {
        expectBaseUtility(tab, "min-width", "calc(var(--spacing) * 11)")
        expectBaseUtility(tab, "min-height", "calc(var(--spacing) * 11)")
        expectBaseUtility(tab, "padding-inline", "var(--spacing-2)")
        expectBaseUtility(tab.querySelector("span")!, "overflow-wrap", "break-word")
      }
    }
  )

  it("uses roving focus and arrow keys for the status tabs", () => {
    render(<EventsHeader {...defaultProps} tab="active" />)
    const tabs = screen.getAllByRole("tab")

    expect(tabs[0]).toHaveAttribute("tabindex", "0")
    expect(tabs[1]).toHaveAttribute("tabindex", "-1")
    tabs[0]!.focus()
    fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" })

    expect(defaultProps.onTabChange).toHaveBeenCalledWith("archive")
    expect(tabs[1]).toHaveFocus()
  })

  it("supports Home, End, left navigation, and active-tab fallback focus", () => {
    render(<EventsHeader {...defaultProps} tab="archive" />)
    const tablist = screen.getByRole("tablist")
    const tabs = screen.getAllByRole("tab")

    fireEvent.keyDown(tablist, { key: "Enter" })
    expect(defaultProps.onTabChange).not.toHaveBeenCalled()

    tabs[1]!.focus()
    fireEvent.keyDown(tablist, { key: "ArrowLeft" })
    expect(defaultProps.onTabChange).toHaveBeenLastCalledWith("active")
    expect(tabs[0]).toHaveFocus()

    fireEvent.keyDown(tablist, { key: "End" })
    expect(defaultProps.onTabChange).toHaveBeenLastCalledWith("my")
    expect(tabs[2]).toHaveFocus()

    fireEvent.keyDown(tablist, { key: "Home" })
    expect(defaultProps.onTabChange).toHaveBeenLastCalledWith("active")
    expect(tabs[0]).toHaveFocus()

    const outside = document.createElement("button")
    document.body.appendChild(outside)
    outside.focus()
    fireEvent.keyDown(tablist, { key: "ArrowRight" })
    expect(defaultProps.onTabChange).toHaveBeenLastCalledWith("my")
    expect(tabs[2]).toHaveFocus()
    outside.remove()
  })

  it("leaves focus unchanged when a tablist temporarily has no usable destination", () => {
    render(<EventsHeader {...defaultProps} />)
    const tablist = screen.getByRole("tablist")
    const tabs = screen.getAllByRole("tab")

    const querySelectorAllSpy = vi.spyOn(tablist, "querySelectorAll")
    querySelectorAllSpy.mockReturnValueOnce([] as unknown as NodeListOf<HTMLButtonElement>)
    fireEvent.keyDown(tablist, { key: "ArrowRight" })
    expect(defaultProps.onTabChange).not.toHaveBeenCalled()

    const extraButton = document.createElement("button")
    tabs[2]!.focus()
    querySelectorAllSpy.mockReturnValueOnce([
      ...tabs,
      extraButton,
    ] as unknown as NodeListOf<HTMLButtonElement>)
    fireEvent.keyDown(tablist, { key: "End" })
    expect(defaultProps.onTabChange).not.toHaveBeenCalled()

    tabs[0]!.focus()
    querySelectorAllSpy.mockReturnValueOnce([
      tabs[0],
      undefined,
      tabs[2],
    ] as unknown as NodeListOf<HTMLButtonElement>)
    fireEvent.keyDown(tablist, { key: "ArrowRight" })
    expect(defaultProps.onTabChange).not.toHaveBeenCalled()
  })

  it("calls onCategoryChange when a category is clicked", () => {
    render(<EventsHeader {...defaultProps} />)
    // There should be a generic "all" category first
    fireEvent.click(screen.getByRole("button", { name: /^All$/i }))
    expect(defaultProps.onCategoryChange).toHaveBeenCalledWith("all")
  })

  it("cycles sort mode on click", () => {
    render(<EventsHeader {...defaultProps} sortMode="newest" />)
    // SORT_CYCLE: ["newest", "popular", "upcoming"]
    const sortBtn = screen.getByRole("button", { name: /Sort: Later dates first/i })
    fireEvent.click(sortBtn)
    expect(defaultProps.onSortChange).toHaveBeenCalledWith("popular")
  })

  it("uses the approved Russian label for the existing newest token", async () => {
    await act(async () => {
      await i18n.changeLanguage("ru")
    })
    render(<EventsHeader {...defaultProps} sortMode="newest" />)
    expect(screen.getByRole("button", { name: "Сортировка: Поздние сначала" })).toBeInTheDocument()
  })

  it("covers the remaining sort cycle states", () => {
    const { rerender } = render(<EventsHeader {...defaultProps} sortMode="popular" />)
    const sortBtn = screen.getByRole("button", { name: /Sort: Popular/i })
    fireEvent.click(sortBtn)
    expect(defaultProps.onSortChange).toHaveBeenCalledWith("upcoming")

    rerender(<EventsHeader {...defaultProps} sortMode="upcoming" />)
    fireEvent.click(screen.getByRole("button", { name: /Sort: Upcoming/i }))
    expect(defaultProps.onSortChange).toHaveBeenCalledWith("newest")
  })

  it("opens the filter popover, updates values, and resets them", () => {
    render(<EventsHeader {...defaultProps} />)
    const filterButton = screen.getByRole("button", { name: /Open filters/i })
    expect(filterButton).toHaveClass("size-11")
    fireEvent.click(filterButton)

    expect(screen.getByRole("dialog")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /This week/i }))
    fireEvent.change(screen.getByLabelText(/Location/i), { target: { value: "Main hall" } })
    expect(defaultProps.onDateRangeChange).toHaveBeenCalledWith("week")
    expect(defaultProps.onLocationChange).toHaveBeenCalledWith("Main hall")

    fireEvent.click(screen.getByRole("button", { name: /Reset/i }))
    expect(defaultProps.onDateRangeChange).toHaveBeenCalledWith("")
    expect(defaultProps.onLocationChange).toHaveBeenCalledWith("")
  })

  it("shows active filter state and closes the popover with Done", () => {
    render(<EventsHeader {...defaultProps} dateRange="today" locationFilter="Library" />)
    const filterButton = screen.getByRole("button", { name: /Open filters/i })
    expect(filterButton.className).toContain("text-brand")
    expect(filterButton.querySelector('[aria-hidden="true"]')).toBeInTheDocument()

    fireEvent.click(filterButton)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /Done/i }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("updates sticky state from IntersectionObserver and disconnects on unmount", () => {
    const { container, unmount } = render(<EventsHeader {...defaultProps} />)
    expect(container.querySelector(".events-sticky-categories")).toHaveAttribute(
      "data-stuck",
      "false"
    )

    act(() => {
      intersectionCallback?.([], {} as IntersectionObserver)
    })
    expect(container.querySelector(".events-sticky-categories")).toHaveAttribute(
      "data-stuck",
      "false"
    )

    act(() => {
      intersectionCallback?.(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver
      )
    })
    expect(container.querySelector(".events-sticky-categories")).toHaveAttribute(
      "data-stuck",
      "true"
    )

    act(() => {
      intersectionCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver
      )
    })
    expect(container.querySelector(".events-sticky-categories")).toHaveAttribute(
      "data-stuck",
      "false"
    )
    unmount()
  })

  it("renders the sliding tab indicator with and without reduced motion", () => {
    vi.mocked(useSlidingIndicator).mockReturnValue({ left: 4, top: 2, width: 80, height: 32 })
    const { container, rerender } = render(<EventsHeader {...defaultProps} />)
    const indicator = container.querySelector('[aria-hidden="true"].z-negative')
    expect(indicator).toHaveStyle({
      transform: "translate3d(4px, 2px, 0)",
      width: "80px",
      height: "32px",
    })
    expect(indicator?.getAttribute("style")).toContain("250ms")

    vi.mocked(useMediaQuery).mockReturnValue(true)
    rerender(<EventsHeader {...defaultProps} tab="archive" />)
    expect(container.querySelector('[aria-hidden="true"].z-negative')).toHaveStyle({
      transition: "none",
    })
  })

  it("keeps category pills at their label width so a narrow toolbar scrolls instead of overlapping", () => {
    render(<EventsHeader {...defaultProps} />)
    const toolbar = screen.getByRole("toolbar")
    // min-w-[44px] replaces the flex item's automatic minimum width, so without
    // shrink-0 a nowrap row squeezes every pill to 44px and the labels overlap.
    expect(toolbar).toHaveClass("max-sm:flex-nowrap", "max-sm:overflow-x-auto", "sm:flex-wrap")
    const buttons = Array.from(toolbar.querySelectorAll("button"))
    expect(buttons.map((button) => button.textContent)).toEqual(
      expect.arrayContaining(["All", "Seminar", "Conference", "Workshop"])
    )
    for (const button of buttons) {
      expectBaseUtility(button, "flex-shrink", "0")
    }
  })

  it("keeps the search field and category pills at the 44px target size", () => {
    render(<EventsHeader {...defaultProps} />)
    expectBaseUtility(
      screen.getByRole("textbox", { name: /Search events/i }),
      "min-height",
      "calc(var(--spacing) * 11)"
    )
    const buttons = Array.from(screen.getByRole("toolbar").querySelectorAll("button"))
    for (const button of buttons.slice(0, -1)) {
      expectBaseUtility(button, "min-width", "44px")
      expectBaseUtility(button, "justify-content", "center")
    }
  })

  it("supports category selection and arrow-key wrapping", () => {
    const onCategoryChange = vi.fn()
    render(
      <EventsHeader
        {...defaultProps}
        activeCategory="lecture"
        onCategoryChange={onCategoryChange}
      />
    )
    const toolbar = screen.getByRole("toolbar")
    const buttons = toolbar.querySelectorAll("button")
    const allButton = buttons[0]!
    const lectureButton = buttons[1]!
    const sortButton = buttons[buttons.length - 1]!

    expect(lectureButton).toHaveAttribute("aria-current", "page")
    fireEvent.click(lectureButton)
    expect(onCategoryChange).toHaveBeenCalledWith("lecture")

    allButton.focus()
    fireEvent.keyDown(toolbar, { key: "ArrowLeft" })
    expect(sortButton).toHaveFocus()
    fireEvent.keyDown(toolbar, { key: "ArrowRight" })
    expect(allButton).toHaveFocus()

    fireEvent.keyDown(toolbar, { key: "Enter" })
    const outsideButton = document.createElement("button")
    document.body.appendChild(outsideButton)
    outsideButton.focus()
    fireEvent.keyDown(toolbar, { key: "ArrowRight" })
    expect(outsideButton).toHaveFocus()
    outsideButton.remove()
  })
})
