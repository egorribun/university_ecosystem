/**
 * Coverage tests for NewsHeader (testing session 9).
 *
 * Functions coverage was 1/8 — the inline JSX handlers (search change/clear,
 * category pills, saved filter, sort toggle, admin add) were unexercised.
 */
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { describe, expect, it, vi } from "vitest"
import { useState } from "react"

import { NewsHeader } from "@/features/news/components/NewsHeader"
import type { NewsCategory } from "@/features/news/categories"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

type Props = Parameters<typeof NewsHeader>[0]

const renderHeader = async (overrides: Partial<Props> = {}) => {
  const props: Props = {
    onAddClick: vi.fn(),
    isAdmin: false,
    newsCount: 7,
    searchQuery: "",
    onSearchChange: vi.fn(),
    activeCategory: "all",
    onCategoryChange: vi.fn(),
    sortMode: "newest",
    onSortChange: vi.fn(),
    bookmarkCount: 0,
    ...overrides,
  }
  await renderWithRouter({
    ui: () => <NewsHeader {...props} />,
    authProvider: false,
  })
  return props
}

describe("NewsHeader", () => {
  it("keeps the count separate from the localized heading name", async () => {
    await renderHeader()
    expect(screen.getByRole("heading", { level: 1, name: "University news" })).toBeInTheDocument()
    expect(screen.getByRole("status", { name: "University news: 7" })).toHaveTextContent("7")
  })

  it("renders the news count badge and search input", async () => {
    await renderHeader()
    expect(screen.getByText("7")).toBeInTheDocument()
    expect(screen.getByRole("textbox")).toBeInTheDocument()
  })

  it("fires onSearchChange when typing in the search field", async () => {
    const props = await renderHeader()
    await userEvent.type(screen.getByRole("textbox"), "a")
    expect(props.onSearchChange).toHaveBeenCalledWith("a")
  })

  it("clears the search via the clear button", async () => {
    const props = await renderHeader({ searchQuery: "rust" })
    const clearButton = screen.getByRole("button", { name: /clear/i })
    expect(clearButton).toHaveClass("size-11")
    await userEvent.click(clearButton)
    expect(props.onSearchChange).toHaveBeenCalledWith("")
  })

  it("returns keyboard focus to the search field after clearing the query", async () => {
    const ControlledHeader = () => {
      const [searchQuery, setSearchQuery] = useState("rust")
      return (
        <NewsHeader
          onAddClick={vi.fn()}
          isAdmin={false}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          activeCategory="all"
          onCategoryChange={vi.fn()}
          sortMode="newest"
          onSortChange={vi.fn()}
        />
      )
    }
    await renderWithRouter({ ui: () => <ControlledHeader />, authProvider: false })
    const user = userEvent.setup()
    const searchInput = screen.getByRole("textbox")
    const clearButton = screen.getByRole("button", { name: /clear/i })

    searchInput.focus()
    await user.tab()
    expect(clearButton).toHaveFocus()
    await user.keyboard("{Enter}")

    expect(searchInput).toHaveValue("")
    expect(clearButton).not.toBeInTheDocument()
    expect(searchInput).toHaveFocus()
  })

  it("keeps the search field and short category labels at the 44px target size", async () => {
    await renderHeader({ bookmarkCount: 1 })
    expectBaseUtility(screen.getByRole("textbox"), "min-height", "calc(var(--spacing) * 11)")
    const toolbar = screen.getByRole("toolbar", { name: /filter news by category/i })
    const categoryButtons = Array.from(toolbar.querySelectorAll("button")).filter(
      (button) => !button.getAttribute("aria-label")?.startsWith("Sort")
    )
    expect(categoryButtons.map((button) => button.textContent)).toContain("All")
    for (const button of categoryButtons) {
      expectBaseUtility(button, "min-width", "44px")
      expectBaseUtility(button, "min-height", "44px")
    }
  })

  it("keeps category pills at their label width so a narrow toolbar scrolls instead of overlapping", async () => {
    await renderHeader({ bookmarkCount: 1 })
    const toolbar = screen.getByRole("toolbar", { name: /filter news by category/i })
    // min-w-[44px] replaces the flex item's automatic minimum width, so without
    // shrink-0 a nowrap row squeezes every pill to 44px and the labels overlap.
    expect(toolbar).toHaveClass("max-sm:flex-nowrap", "max-sm:overflow-x-auto", "sm:flex-wrap")
    const buttons = Array.from(toolbar.querySelectorAll("button"))
    expect(buttons.map((button) => button.textContent)).toEqual(
      expect.arrayContaining(["All", "Education", "Sport", "Events", "Campus", "Saved(1)"])
    )
    for (const button of buttons) {
      expectBaseUtility(button, "flex-shrink", "0")
    }
  })

  it("changes category via the All pill and category pills", async () => {
    const props = await renderHeader({ activeCategory: "all" })
    const allPill = screen.getByRole("button", { current: "page" })
    expect(allPill).toBeInTheDocument()

    // Click a non-active category pill (any pill that is not aria-current).
    const pills = screen
      .getAllByRole("button")
      .filter((b) => b.getAttribute("aria-current") !== "page")
    expect(pills.length).toBeGreaterThan(0)
    await userEvent.click(pills[0]!)
    expect(props.onCategoryChange).toHaveBeenCalled()

    await userEvent.click(allPill)
    expect(props.onCategoryChange).toHaveBeenCalledWith("all")
  })

  it("exposes 44px category targets in a keyboard-navigable toolbar", async () => {
    await renderHeader()
    const toolbar = screen.getByRole("toolbar", { name: /filter news by category/i })
    const allButton = screen.getByRole("button", { name: /^all$/i })
    const categoryButtons = toolbar.querySelectorAll<HTMLButtonElement>("button")

    expect(allButton).toHaveClass("min-h-[44px]")
    allButton.focus()
    await userEvent.keyboard("{ArrowRight}")
    expect(categoryButtons[1]).toHaveFocus()
    await userEvent.keyboard("{ArrowLeft}")
    expect(allButton).toHaveFocus()

    fireEvent.keyDown(toolbar, { key: "Enter" })
    allButton.blur()
    fireEvent.keyDown(toolbar, { key: "ArrowRight" })
    expect(document.activeElement).not.toBe(categoryButtons[1])
  })

  it("centers a newly active category inside the horizontal toolbar without moving page scroll", async () => {
    const toolbarScrollTo = vi.fn()
    const pageScrollTo = vi.fn()
    const originalElementScrollTo = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollTo"
    )
    const originalWindowScrollTo = Object.getOwnPropertyDescriptor(window, "scrollTo")
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: toolbarScrollTo,
    })
    Object.defineProperty(window, "scrollTo", {
      configurable: true,
      value: pageScrollTo,
    })

    const makeRect = (left: number, width: number) =>
      ({
        x: left,
        y: 0,
        left,
        top: 0,
        right: left + width,
        bottom: 44,
        width,
        height: 44,
        toJSON: () => ({}),
      }) as DOMRect

    const StatefulNewsHeader = () => {
      const [activeCategory, setActiveCategory] = useState<NewsCategory | "all" | "saved">("all")
      return (
        <NewsHeader
          onAddClick={vi.fn()}
          isAdmin={false}
          searchQuery=""
          onSearchChange={vi.fn()}
          activeCategory={activeCategory}
          onCategoryChange={setActiveCategory}
          sortMode="newest"
          onSortChange={vi.fn()}
        />
      )
    }

    let view: Awaited<ReturnType<typeof renderWithRouter>> | undefined
    try {
      view = await renderWithRouter({ ui: StatefulNewsHeader, authProvider: false })
      const toolbar = screen.getByRole("toolbar")
      Object.defineProperties(toolbar, {
        scrollWidth: { configurable: true, value: 600 },
        clientWidth: { configurable: true, value: 300 },
        scrollLeft: { configurable: true, writable: true, value: 20 },
      })
      toolbar.getBoundingClientRect = () => makeRect(0, 300)
      const scienceButton = screen.getByRole("button", { name: /science/i })
      scienceButton.getBoundingClientRect = () => makeRect(240, 80)

      pageScrollTo.mockClear()
      await userEvent.click(scienceButton)

      await waitFor(() =>
        expect(toolbarScrollTo).toHaveBeenCalledWith({
          left: 150,
          top: 0,
          behavior: "instant",
        })
      )
      expect(screen.getByRole("button", { name: /science/i })).toHaveAttribute(
        "aria-current",
        "page"
      )
      expect(pageScrollTo).not.toHaveBeenCalled()

      const allButton = screen.getByRole("button", { name: /^all$/i })
      allButton.getBoundingClientRect = () => makeRect(110, 80)
      toolbarScrollTo.mockClear()
      await userEvent.click(allButton)
      expect(allButton).toHaveAttribute("aria-current", "page")
      expect(toolbarScrollTo).not.toHaveBeenCalled()
      expect(pageScrollTo).not.toHaveBeenCalled()
    } finally {
      view?.unmount()
      if (originalElementScrollTo) {
        Object.defineProperty(HTMLElement.prototype, "scrollTo", originalElementScrollTo)
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
      }
      if (originalWindowScrollTo) {
        Object.defineProperty(window, "scrollTo", originalWindowScrollTo)
      } else {
        Reflect.deleteProperty(window, "scrollTo")
      }
    }
  })

  it("keeps the sticky category bar below a changing mobile visual viewport offset", async () => {
    const originalViewport = Object.getOwnPropertyDescriptor(window, "visualViewport")
    const viewport = Object.assign(new EventTarget(), { offsetTop: 132 })
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport })

    try {
      await renderHeader()
      const bar = document.querySelector<HTMLElement>(".news-sticky-categories")
      expect(bar?.style.getPropertyValue("--visual-viewport-offset-top")).toBe("132px")

      viewport.offsetTop = 80
      act(() => viewport.dispatchEvent(new Event("scroll")))
      await waitFor(() =>
        expect(bar?.style.getPropertyValue("--visual-viewport-offset-top")).toBe("80px")
      )
    } finally {
      cleanup()
      if (originalViewport) Object.defineProperty(window, "visualViewport", originalViewport)
      else Reflect.deleteProperty(window, "visualViewport")
    }
  })

  it("shows the saved filter only when bookmarks exist and selects it", async () => {
    const props = await renderHeader({ bookmarkCount: 3 })
    const savedPill = screen.getByText("(3)").closest("button")
    expect(savedPill).not.toBeNull()
    await userEvent.click(savedPill!)
    expect(props.onCategoryChange).toHaveBeenCalledWith("saved")
  })

  it("pairs the active saved filter with the on-brand text on the solid brand surface", async () => {
    await renderHeader({ activeCategory: "saved", bookmarkCount: 2 })
    const savedPill = screen.getByRole("button", { name: /saved/i })
    expect(savedPill).toHaveAttribute("aria-current", "page")
    expect(savedPill).toHaveClass("bg-brand-solid")
    expectBaseUtility(savedPill, "color", "var(--color-on-brand)")
  })

  it("hides the saved filter when there are no bookmarks", async () => {
    await renderHeader({ bookmarkCount: 0 })
    expect(screen.queryByText(/\(0\)/)).not.toBeInTheDocument()
  })

  it("toggles sort mode newest -> popular and back", async () => {
    const props = await renderHeader({ sortMode: "newest" })
    const sortButton = screen.getByRole("button", { name: /sort/i })
    await userEvent.click(sortButton)
    expect(props.onSortChange).toHaveBeenCalledWith("popular")
  })

  it("toggles sort mode popular -> newest", async () => {
    const props = await renderHeader({ sortMode: "popular" })
    const sortButton = screen.getByRole("button", { name: /sort/i })
    await userEvent.click(sortButton)
    expect(props.onSortChange).toHaveBeenCalledWith("newest")
  })

  it("shows the add button for admins and fires onAddClick", async () => {
    const props = await renderHeader({ isAdmin: true })
    const addButton = document.getElementById("news-header-add-btn")
    expect(addButton).not.toBeNull()
    await userEvent.click(addButton!)
    expect(props.onAddClick).toHaveBeenCalled()
  })

  it("hides the add button for non-admins", async () => {
    await renderHeader({ isAdmin: false })
    expect(document.getElementById("news-header-add-btn")).toBeNull()
  })
})
