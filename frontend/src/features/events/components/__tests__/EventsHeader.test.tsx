import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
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
  const defaultProps = {
    onAddClick: vi.fn(),
    isAdmin: false,
    eventsCount: 42,
    eventsTotal: 42,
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
  })

  it("renders correctly", () => {
    render(<EventsHeader {...defaultProps} />)
    // The count is a status pill beside the heading, not part of its name.
    expect(screen.getByRole("heading", { level: 1, name: "Events" })).toBeInTheDocument()
    expect(screen.getByRole("status", { name: "Events: 42" })).toHaveTextContent("42")
  })

  it("omits the count badge while the total is unknown", () => {
    render(<EventsHeader {...defaultProps} eventsTotal={undefined} />)
    expect(screen.getByRole("heading", { level: 1, name: "Events" })).toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    cleanup()
    render(<EventsHeader {...defaultProps} eventsCount={undefined} eventsTotal={undefined} />)
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("shows only the total once every matching event is listed", () => {
    render(<EventsHeader {...defaultProps} eventsCount={undefined} eventsTotal={5} />)
    expect(screen.getByRole("status", { name: "Events: 5" })).toHaveTextContent(/^5$/)
  })

  it.each([
    ["en", 12, 37, "12 of 37", "Events: 12 of 37"],
    ["en", 0, 1, "0 of 1", "Events: 0 of 1"],
    ["ru", 12, 37, "12 из 37", "Мероприятия: 12 из 37"],
  ] as const)(
    "reads %s N of M while %i of %i matching events are listed",
    async (language, listed, total, text, label) => {
      await act(async () => {
        await i18n.changeLanguage(language)
      })
      render(<EventsHeader {...defaultProps} eventsCount={listed} eventsTotal={total} />)
      expect(screen.getByRole("status", { name: label })).toHaveTextContent(text)
    }
  )

  it("shows Add button only for admins", () => {
    const { rerender } = render(<EventsHeader {...defaultProps} isAdmin={false} />)
    expect(screen.queryByRole("button", { name: "Add event" })).not.toBeInTheDocument()

    rerender(<EventsHeader {...defaultProps} isAdmin={true} />)
    // The Plus icon is the only plus sign: the label itself carries none.
    const addButton = screen.getByRole("button", { name: "Add event" })
    expect(addButton).toHaveTextContent(/^Add event$/)
    expect(addButton.querySelector("svg")).not.toBeNull()
  })

  it("calls onAddClick when Add button is clicked", () => {
    render(<EventsHeader {...defaultProps} isAdmin={true} />)
    fireEvent.click(screen.getByRole("button", { name: "Add event" }))
    expect(defaultProps.onAddClick).toHaveBeenCalledTimes(1)
  })

  it("reserves search padding only for the buttons that are shown", () => {
    const { rerender } = render(<EventsHeader {...defaultProps} searchQuery="" />)
    const input = screen.getByPlaceholderText(/Search events/i)
    // Only the filter button: one 44px slot, so the placeholder is not clipped.
    expect(input).toHaveClass("pr-12")
    expect(input).not.toHaveClass("pr-24")

    rerender(<EventsHeader {...defaultProps} searchQuery="talk" />)
    expect(input).toHaveClass("pr-24")
    expect(input).not.toHaveClass("pr-12")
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
    const archiveTab = screen.getByRole("tab", { name: /Past events/i })
    const reveal = vi.spyOn(archiveTab, "scrollIntoView")
    fireEvent.click(screen.getByText(/Past events/i))
    expect(defaultProps.onTabChange).toHaveBeenCalledWith("archive")
    // A tapped tab half hidden at the row's edge scrolls fully into view,
    // moving only the tab row, never the page.
    expect(reveal).toHaveBeenCalledOnce()
    expect(reveal).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" })
  })

  it("starts the status capsule at the left edge and scrolls the row sideways when it does not fit", () => {
    render(<EventsHeader {...defaultProps} />)

    const tablist = screen.getByRole("tablist")
    // The tablist itself is the scroll container. Like the category row it
    // stays inside the page gutter instead of bleeding to the screen edge.
    expect(tablist).toHaveClass("flex")
    expect(tablist).not.toHaveClass("justify-center", "w-full", "max-sm:-mx-4", "max-sm:px-4")
    expectBaseUtility(tablist, "overflow-x", "auto")
    expectBaseUtility(tablist, "scrollbar-width", "none")

    // Every segmented control is left-aligned: no auto margins centre the
    // capsule, so it starts at the scroll origin and an overflowing capsule is
    // never clipped on the left. It keeps its full width rather than
    // squeezing the tabs.
    const capsule = screen.getAllByRole("tab")[0]!.parentElement!
    expect(capsule).toHaveClass("inline-flex")
    expect(capsule).not.toHaveClass("max-w-full", "mx-auto")
    expectBaseUtility(capsule, "flex-shrink", "0")
    for (const tab of screen.getAllByRole("tab")) expect(tab).toHaveClass("min-h-11")
  })

  it.each([
    ["en", ["Current", "Past events", "My events"]],
    ["ru", ["Актуальные", "Прошедшие", "Мои мероприятия"]],
  ] as const)(
    "keeps every %s tab label on one line without reducing targets",
    async (language, labels) => {
      await act(async () => {
        await i18n.changeLanguage(language)
      })
      render(<EventsHeader {...defaultProps} />)
      const tabs = screen.getAllByRole("tab")
      expect(tabs.map((tab) => tab.textContent)).toEqual(labels)
      for (const tab of tabs) {
        // min-w-11 replaces the flex item's automatic minimum width, so without
        // shrink-0 the tabs would be squeezed below their labels again.
        expectBaseUtility(tab, "flex-shrink", "0")
        expectBaseUtility(tab, "white-space", "nowrap")
        expectBaseUtility(tab, "min-width", "calc(var(--spacing) * 11)")
        expectBaseUtility(tab, "min-height", "calc(var(--spacing) * 11)")
        expectBaseUtility(tab, "padding-inline", "var(--spacing-2)")
        // The phone type size is the dashboard segment control's text-sm, and
        // it survives cn(): text-body-sm was merged away as a colour class.
        expect(tab).toHaveClass("text-sm", "sm:text-base")
        expect(tab).not.toHaveClass("text-body-sm")
        expectBaseUtility(tab, "font-size", "var(--text-sm)")
        // Breaking inside a word ("Актуальны|е") is never allowed.
        expect(tab.querySelector("span")).not.toHaveClass("wrap-break-word")
      }
    }
  )

  it("uses roving focus and arrow keys for the status tabs", () => {
    render(<EventsHeader {...defaultProps} tab="active" />)
    const tabs = screen.getAllByRole("tab")
    const reveal = vi.spyOn(tabs[1]!, "scrollIntoView")

    expect(tabs[0]).toHaveAttribute("tabindex", "0")
    expect(tabs[1]).toHaveAttribute("tabindex", "-1")
    // The container handles the keys but is not a tab stop itself.
    expect(screen.getByRole("tablist")).toHaveAttribute("tabindex", "-1")
    tabs[0]!.focus()
    fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" })

    expect(defaultProps.onTabChange).toHaveBeenCalledWith("archive")
    expect(tabs[1]).toHaveFocus()
    // Focus alone does not scroll a half-visible tab; the row reveals it.
    expect(reveal).toHaveBeenCalledOnce()
    expect(reveal).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" })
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

  it("mutes the filter button and hides its dot while no filter is applied", () => {
    render(<EventsHeader {...defaultProps} />)
    const filterButton = screen.getByRole("button", { name: /Open filters/i })
    expect(filterButton).toHaveClass("text-(--text-secondary)", "hover:text-text-primary")
    expect(filterButton).not.toHaveClass("text-brand")
    expect(filterButton.querySelector('[aria-hidden="true"].bg-brand')).toBeNull()

    cleanup()
    render(<EventsHeader {...defaultProps} dateRange="today" />)
    const activeButton = screen.getByRole("button", { name: /Open filters/i })
    expect(activeButton).toHaveClass("text-brand")
    expect(activeButton).not.toHaveClass("text-(--text-secondary)", "hover:text-text-primary")
  })

  it("emphasises only the selected status tab", () => {
    const { rerender } = render(<EventsHeader {...defaultProps} tab="active" />)
    const [current, archive, mine] = screen.getAllByRole("tab")

    expect(current).toHaveClass("text-text-primary")
    expect(current).not.toHaveClass("text-(--text-secondary)", "hover:text-text-primary")
    for (const idle of [archive, mine]) {
      expect(idle).toHaveClass("text-(--text-secondary)", "hover:text-text-primary")
      expect(idle).not.toHaveClass("text-text-primary")
    }

    rerender(<EventsHeader {...defaultProps} tab="archive" />)
    expect(archive).toHaveClass("text-text-primary")
    expect(archive).not.toHaveClass("text-(--text-secondary)")
    expect(current).toHaveClass("text-(--text-secondary)", "hover:text-text-primary")
    expect(current).not.toHaveClass("text-text-primary")
  })

  it("keeps the category row in the page flow with the sort toggle outside the chip scroller", () => {
    const { container } = render(<EventsHeader {...defaultProps} />)
    const row = container.querySelector(".events-category-bar")
    const toolbar = screen.getByRole("toolbar", { name: /category filter/i })
    const sort = screen.getByRole("button", { name: /^Sort:/i })

    // The row scrolls with the page: it has no stuck-state hook any more.
    expect(row).not.toHaveAttribute("data-stuck")
    expect(row).toContainElement(toolbar)
    // On phones the chips scroll sideways; the sort toggle stays visible.
    expect(row).toContainElement(sort)
    expect(toolbar).not.toContainElement(sort)
    expect(container.querySelector("header")).not.toContainElement(toolbar)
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
    // The pill takes the raised popover fill (white in light, a step lighter
    // than the track in dark), not the card surface that sank in dark mode.
    expect(indicator).toHaveClass("bg-(--bg-popover)")
    expect(indicator).not.toHaveClass("bg-surface")
    expectBaseUtility(indicator as HTMLElement, "background-color", "var(--bg-popover)")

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
    for (const button of [...buttons, screen.getByRole("button", { name: /^Sort:/i })]) {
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
    const lastCategoryButton = buttons[buttons.length - 1]!

    expect(lectureButton).toHaveAttribute("aria-current", "page")
    fireEvent.click(lectureButton)
    expect(onCategoryChange).toHaveBeenCalledWith("lecture")

    allButton.focus()
    fireEvent.keyDown(toolbar, { key: "ArrowLeft" })
    expect(lastCategoryButton).toHaveFocus()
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

  it("hides search and clear controls on the My tab and ignores location in the filter indicator", () => {
    render(
      <EventsHeader
        {...defaultProps}
        tab="my"
        searchQuery="robotics"
        locationFilter="Hall A"
        dateRange=""
      />
    )

    expect(screen.queryByRole("textbox", { name: "Search events" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument()

    const filterButton = screen.getByRole("button", { name: "Open filters panel" })
    expect(filterButton).toBeVisible()
    expect(filterButton).not.toHaveClass("text-brand")
    expect(filterButton.querySelector("span")).toBeNull()
  })

  it("shows only date range controls on the My tab while preserving search and location values for other tabs", () => {
    const props = {
      ...defaultProps,
      searchQuery: "robotics",
      locationFilter: "Hall A",
      dateRange: "" as const,
    }
    const { rerender } = render(<EventsHeader {...props} tab="my" />)

    fireEvent.click(screen.getByRole("button", { name: "Open filters panel" }))
    const myDialog = screen.getByRole("dialog")
    for (const label of ["Today", "This week", "This month", "All dates"]) {
      expect(within(myDialog).getByRole("button", { name: label })).toBeInTheDocument()
    }
    expect(within(myDialog).queryByLabelText("Location")).not.toBeInTheDocument()
    fireEvent.click(within(myDialog).getByRole("button", { name: "Done" }))

    for (const otherTab of ["active", "archive"] as const) {
      rerender(<EventsHeader {...props} tab={otherTab} />)
      expect(screen.getByRole("textbox", { name: "Search events" })).toHaveValue("robotics")
      fireEvent.click(screen.getByRole("button", { name: "Open filters panel" }))
      expect(within(screen.getByRole("dialog")).getByLabelText("Location")).toHaveValue("Hall A")
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Done" }))
    }
  })

  it("shows Add event and active date filter dot on the My tab for admins", () => {
    render(<EventsHeader {...defaultProps} tab="my" isAdmin={true} dateRange="today" />)

    expect(screen.queryByRole("textbox", { name: "Search events" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Add event" })).toBeInTheDocument()

    const filterButton = screen.getByRole("button", { name: "Open filters panel" })
    expect(filterButton).toHaveClass("text-brand")
    expect(filterButton.querySelector("span")).not.toBeNull()
  })
})
