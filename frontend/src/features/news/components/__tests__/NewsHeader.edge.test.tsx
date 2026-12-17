import { cleanup, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18n.helper"
import { NewsHeader } from "../NewsHeader"

type HeaderProps = Parameters<typeof NewsHeader>[0]

function makeProps(overrides: Partial<HeaderProps> = {}): HeaderProps {
  return {
    onAddClick: vi.fn(),
    isAdmin: false,
    newsCount: 12,
    searchQuery: "",
    onSearchChange: vi.fn(),
    activeCategory: "all",
    onCategoryChange: vi.fn(),
    sortMode: "newest",
    onSortChange: vi.fn(),
    bookmarkCount: 0,
    ...overrides,
  }
}

function makeRect(left: number, width: number): DOMRect {
  return {
    x: left,
    y: 0,
    left,
    top: 0,
    right: left + width,
    bottom: 44,
    width,
    height: 44,
    toJSON: () => ({}),
  }
}

describe("NewsHeader edge behaviors", () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("lazily loads news and common namespaces and renders localized sort, clear, and admin add controls", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const props = makeProps({
      isAdmin: true,
      searchQuery: "campus",
      sortMode: "newest",
    })

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <NewsHeader {...props} />
      </I18nextProvider>
    )

    expect(screen.getByRole("heading", { level: 1, name: enNews.pageTitle })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enCommon.buttons.clear })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: enNews.actions.add })).toBeInTheDocument()

    const newestSortButton = screen.getByRole("button", {
      name: `${enNews.sort.label}: ${enNews.sort.newest}`,
    })
    expect(newestSortButton).toHaveTextContent(enNews.sort.newest)

    rerender(
      <I18nextProvider i18n={i18n}>
        <NewsHeader {...props} sortMode="popular" />
      </I18nextProvider>
    )

    const popularSortButton = screen.getByRole("button", {
      name: `${enNews.sort.label}: ${enNews.sort.popular}`,
    })
    expect(popularSortButton).toHaveTextContent(enNews.sort.popular)
  })

  it("marks only the selected All or Saved chip as active and current", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const base = makeProps({
      activeCategory: "all",
      bookmarkCount: 3,
      newsCount: undefined,
    })

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <NewsHeader {...base} />
      </I18nextProvider>
    )

    expect(screen.queryByRole("status")).not.toBeInTheDocument()

    const allChip = screen.getByRole("button", { name: enNews.categories.all })
    const savedChip = screen.getByRole("button", { name: `${enNews.categories.saved}(3)` })
    const educationChip = screen.getByRole("button", { name: enNews.categories.education })

    expect(allChip).toHaveAttribute("aria-current", "page")
    expect(allChip).toHaveAttribute("data-active", "true")

    expect(savedChip).not.toHaveAttribute("aria-current")
    expect(savedChip).not.toHaveAttribute("data-active")
    expect(educationChip).not.toHaveAttribute("aria-current")
    expect(educationChip).not.toHaveAttribute("data-active")

    rerender(
      <I18nextProvider i18n={i18n}>
        <NewsHeader {...base} activeCategory="saved" />
      </I18nextProvider>
    )

    expect(savedChip).toHaveAttribute("aria-current", "page")
    expect(savedChip).toHaveAttribute("data-active", "true")
    expect(allChip).not.toHaveAttribute("aria-current")
    expect(allChip).not.toHaveAttribute("data-active")
  })

  it("centers the All chip in an overflowing toolbar when switching back to All", () => {
    const i18n = createLazyI18n({ news: enNews, common: enCommon })
    const scrollToSpy = vi.fn()
    const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo")
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollToSpy,
    })

    try {
      const base = makeProps({ activeCategory: "campus" })
      const { rerender } = render(
        <I18nextProvider i18n={i18n}>
          <NewsHeader {...base} />
        </I18nextProvider>
      )

      const toolbar = screen.getByRole("toolbar", { name: enNews.aria.categoryFilter })
      Object.defineProperties(toolbar, {
        scrollWidth: { configurable: true, value: 600 },
        clientWidth: { configurable: true, value: 300 },
        scrollLeft: { configurable: true, writable: true, value: 200 },
      })
      toolbar.getBoundingClientRect = () => makeRect(0, 300)

      const allChip = screen.getByRole("button", { name: enNews.categories.all })
      allChip.getBoundingClientRect = () => makeRect(-120, 60)

      scrollToSpy.mockClear()
      rerender(
        <I18nextProvider i18n={i18n}>
          <NewsHeader {...base} activeCategory="all" />
        </I18nextProvider>
      )

      expect(scrollToSpy).toHaveBeenCalledWith({
        left: 0,
        top: 0,
        behavior: "instant",
      })
    } finally {
      if (originalScrollTo) {
        Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollTo)
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
      }
    }
  })
})
