import { act, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { NewsHeader } from "@/features/news/components/NewsHeader"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"

type Props = Parameters<typeof NewsHeader>[0]

const renderHeader = async (overrides: Partial<Props> = {}) => {
  const props: Props = {
    onAddClick: vi.fn(),
    isAdmin: false,
    newsCount: undefined,
    searchQuery: "",
    onSearchChange: vi.fn(),
    activeCategory: "saved",
    onCategoryChange: vi.fn(),
    sortMode: "popular",
    onSortChange: vi.fn(),
    bookmarkCount: 2,
    ...overrides,
  }

  const result = await renderWithRouter({
    ui: () => <NewsHeader {...props} />,
    authProvider: false,
  })
  return { ...result, props }
}

describe("NewsHeader — category row and optional branches", () => {
  it("keeps the category row in the page flow with the sort control outside the chip scroller", async () => {
    const { container } = await renderHeader()
    const row = container.querySelector(".news-category-bar")
    const toolbar = screen.getByRole("toolbar", { name: /filter news by category/i })
    const sort = screen.getByRole("button", { name: /sort: popular/i })

    expect(screen.getByRole("heading")).toBeInTheDocument()
    // The row scrolls with the page: it has no stuck-state hook any more.
    expect(row).not.toHaveAttribute("data-stuck")
    expect(row).toContainElement(toolbar)
    // On phones the chips scroll sideways; the sort toggle stays visible.
    expect(row).toContainElement(sort)
    expect(toolbar).not.toContainElement(sort)
    expect(within(toolbar).getByRole("button", { name: /saved/i })).toHaveAttribute(
      "aria-current",
      "page"
    )
    // The category row sits after <header>, so a scrolled chip never counts
    // as header overflow on a narrow phone.
    expect(container.querySelector("header")).not.toContainElement(toolbar)
  })

  it("renders the optional category/count states and forwards their handlers", async () => {
    const { props } = await renderHeader({ newsCount: 0, activeCategory: "all" })

    expect(screen.getByText("0")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /saved/i })).toBeInTheDocument()

    await act(async () => {
      screen.getByRole("button", { name: /saved/i }).click()
      screen.getByRole("button", { name: /sort: popular/i }).click()
    })

    expect(props.onCategoryChange).toHaveBeenCalledWith("saved")
    expect(props.onSortChange).toHaveBeenCalledWith("newest")
  })

  it("marks an active category and forwards its exact identifier", async () => {
    const { props } = await renderHeader({ activeCategory: "education" })
    const activeCategory = screen.getAllByRole("button", { current: "page" })[0]

    expect(activeCategory).toBeDefined()
    expect(activeCategory).toHaveAttribute("aria-current", "page")
    await act(async () => {
      activeCategory?.click()
    })

    expect(props.onCategoryChange).toHaveBeenCalledWith("education")
  })
})
