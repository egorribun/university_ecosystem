import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { fireEvent, render, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { NewsItem } from "@/api/news"

const { state, mockResetEtagCache } = vi.hoisted(() => ({
  state: {
    auth: { current: { user: { role: "admin" } as { role: string } | null } },
    language: { current: "en" },
    online: { current: true },
    debounced: { current: "" },
    bookmarks: { current: new Set<string>() },
    url: { current: { params: { q: "", cat: "all", sort: "newest" } } },
    query: {
      current: {
        news: [] as NewsItem[],
        queryKey: ["news", "list", { language: "en", limit: 12 }],
        isPending: undefined as boolean | undefined,
        isLoading: false,
        isError: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: true,
        fetchNextPage: vi.fn(),
      },
    },
    mockSetParam: vi.fn(),
    mockRegisterRef: vi.fn(),
    mockResetEtagCache: vi.fn(),
  },
  mockResetEtagCache: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => state.auth.current,
}))
vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: state.language.current }),
}))
vi.mock("@/hooks/useOnlineStatus", () => ({
  useOnlineStatus: () => state.online.current,
}))
vi.mock("@/hooks/useDebounced", () => ({
  useDebounced: () => state.debounced.current,
}))
vi.mock("@/hooks/useBookmarks", () => ({
  useBookmarks: () => ({
    bookmarks: state.bookmarks.current,
    bookmarkCount: state.bookmarks.current.size,
  }),
}))
const stableHeight = vi.hoisted(() => ({
  value: undefined as number | undefined,
  calls: [] as unknown[][],
}))
vi.mock("@/hooks/ui/useStableListHeight", () => ({
  useStableListHeight: (...args: unknown[]) => {
    stableHeight.calls.push(args)
    return stableHeight.value
  },
}))
vi.mock("@/hooks/useNewsKeyboardNav", () => ({
  useNewsKeyboardNav: () => ({ activeIndex: 1, registerRef: state.mockRegisterRef }),
}))
vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({ params: state.url.current.params, setParam: state.mockSetParam }),
}))
vi.mock("@/api/hooks/news", () => ({
  useNewsListQuery: () => state.query.current,
}))
vi.mock("@/api/client", () => ({
  resetEtagCache: mockResetEtagCache,
}))

vi.mock("@/features/news/components/NewsHeader", () => ({
  NewsHeader: (props: {
    isAdmin: boolean
    newsCount: number
    bookmarkCount: number
    onAddClick: () => void
    onSearchChange: (value: string) => void
    onCategoryChange: (value: string) => void
    onSortChange: (value: string) => void
  }) => (
    <div
      data-testid="news-header"
      data-admin={String(props.isAdmin)}
      data-count={String(props.newsCount)}
      data-bookmarks={String(props.bookmarkCount)}
    >
      <button data-testid="news-add" onClick={props.onAddClick} />
      <input
        data-testid="news-search"
        onChange={(event) => props.onSearchChange(event.currentTarget.value)}
      />
      <button data-testid="news-category-saved" onClick={() => props.onCategoryChange("saved")} />
      <button data-testid="news-category-all" onClick={() => props.onCategoryChange("all")} />
      <button data-testid="news-sort-popular" onClick={() => props.onSortChange("popular")} />
      <button data-testid="news-sort-newest" onClick={() => props.onSortChange("newest")} />
    </div>
  ),
}))

vi.mock("@/features/news/components/NewsList", () => ({
  NewsList: (props: {
    newsList: Array<{ id: string; title: string }>
    isInitialLoading?: boolean
    isError?: boolean
    hasNextPage: boolean
    fetchNextPage: () => void
    refreshNews: () => void
    onAddClick: () => void
  }) => (
    <div
      data-testid="news-list"
      data-loading={String(Boolean(props.isInitialLoading))}
      data-count={String(props.newsList.length)}
      data-error={String(Boolean(props.isError))}
      data-next={String(props.hasNextPage)}
    >
      {props.newsList.map((item) => (
        <span key={item.id}>{item.title}</span>
      ))}
      <button data-testid="news-next" onClick={props.fetchNextPage} />
      <button data-testid="news-refresh" onClick={props.refreshNews} />
      <button data-testid="news-list-add" onClick={props.onAddClick} />
    </div>
  ),
}))

vi.mock("@/features/news/components/NewsFormDialog", () => ({
  NewsFormDialog: (props: { open: boolean; onClose: () => void; onSuccess?: () => void }) => (
    <div
      data-testid="news-form"
      data-open={String(props.open)}
      data-parent-refresh={String(Boolean(props.onSuccess))}
    >
      <button data-testid="news-form-close" onClick={props.onClose} />
    </div>
  ),
}))

vi.mock("@/features/news/components/NewsShortcutsOverlay", () => ({
  NewsShortcutsOverlay: () => <div data-testid="news-shortcuts" />,
}))

import { NewsFeature } from "@/features/news/NewsFeature"

const NEWS = [
  {
    id: "news-education",
    title: "Lecture schedule",
    content: "Semester timetable",
    title_en: null,
    content_en: null,
    created_at: "2026-01-01T00:00:00Z",
    likes_count: 2,
  },
  {
    id: "news-sport",
    title: "Campus update",
    content: "Football tournament",
    title_en: "Sports day",
    content_en: "Competition news",
    created_at: "2026-01-02T00:00:00Z",
    likes_count: 20,
  },
] satisfies NewsItem[]

function renderFeature(
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  return render(
    <QueryClientProvider client={client}>
      <NewsFeature />
    </QueryClientProvider>
  )
}

describe("NewsFeature closure", () => {
  beforeEach(() => {
    state.auth.current = { user: { role: "admin" } }
    state.language.current = "en"
    state.online.current = true
    state.debounced.current = ""
    state.bookmarks.current = new Set()
    state.url.current = { params: { q: "", cat: "all", sort: "newest" } }
    state.query.current = {
      news: NEWS,
      queryKey: ["news", "list", { language: "en", limit: 12 }],
      isPending: undefined,
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      hasNextPage: true,
      fetchNextPage: vi.fn(),
    }
    state.mockSetParam.mockReset()
    state.mockRegisterRef.mockReset()
    mockResetEtagCache.mockReset()
    stableHeight.value = undefined
    stableHeight.calls = []
  })

  it("filters, exposes controls, refreshes, paginates, and opens the form", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(client, "invalidateQueries")
    renderFeature(client)

    expect(screen.getByTestId("news-header")).toHaveAttribute("data-admin", "true")
    expect(screen.getByTestId("news-header")).toHaveAttribute("data-count", "2")
    expect(screen.getByTestId("news-list")).toHaveAttribute("data-next", "true")
    expect(screen.getByText("Lecture schedule")).toBeInTheDocument()

    fireEvent.change(screen.getByTestId("news-search"), { target: { value: "lecture" } })
    fireEvent.click(screen.getByTestId("news-category-saved"))
    fireEvent.click(screen.getByTestId("news-category-all"))
    fireEvent.click(screen.getByTestId("news-sort-popular"))
    fireEvent.click(screen.getByTestId("news-sort-newest"))
    expect(state.mockSetParam).toHaveBeenNthCalledWith(1, "q", "lecture")
    expect(state.mockSetParam).toHaveBeenCalledWith("cat", "saved")
    expect(state.mockSetParam).toHaveBeenCalledWith("cat", "")
    expect(state.mockSetParam).toHaveBeenCalledWith("sort", "popular")
    expect(state.mockSetParam).toHaveBeenCalledWith("sort", "")

    fireEvent.click(screen.getByTestId("news-next"))
    expect(state.query.current.fetchNextPage).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("news-refresh"))
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: state.query.current.queryKey, exact: true })
    fireEvent.click(screen.getByTestId("news-add"))
    expect(screen.getByTestId("news-form")).toHaveAttribute("data-open", "true")
    fireEvent.click(screen.getByTestId("news-form-close"))
    fireEvent.click(screen.getByTestId("news-list-add"))
    expect(screen.getByTestId("news-form")).toHaveAttribute("data-parent-refresh", "false")
    expect(mockResetEtagCache).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("news-shortcuts")).toBeInTheDocument()
  })

  it("forwards query failure state to the news list", () => {
    state.query.current = { ...state.query.current, isError: true }

    renderFeature()

    expect(screen.getByTestId("news-list")).toHaveAttribute("data-error", "true")
  })

  it("keeps initial skeleton loading while online pending and yields offline", () => {
    state.query.current = { ...state.query.current, isPending: true, isLoading: false }
    state.online.current = true
    const view = renderFeature()
    expect(screen.getByTestId("news-list")).toHaveAttribute("data-loading", "true")
    view.unmount()

    state.online.current = false
    renderFeature()
    expect(screen.getByTestId("news-list")).toHaveAttribute("data-loading", "false")
  })

  it("applies saved/popular filters, translated search fields, and offline state", () => {
    state.auth.current = { user: null }
    state.online.current = false
    state.debounced.current = "sports"
    state.bookmarks.current = new Set(["news-sport"])
    state.url.current = { params: { q: "sports", cat: "saved", sort: "popular" } }
    state.query.current = { ...state.query.current, hasNextPage: true }

    renderFeature()

    expect(screen.getByTestId("news-header")).toHaveAttribute("data-admin", "false")
    expect(screen.getByTestId("news-header")).toHaveAttribute("data-count", "1")
    expect(screen.getByTestId("news-list")).toHaveAttribute("data-count", "1")
    expect(screen.getByTestId("news-list")).toHaveAttribute("data-next", "true")
    expect(state.query.current.fetchNextPage).not.toHaveBeenCalled()
    expect(screen.getByText("Campus update")).toBeInTheDocument()
    expect(screen.queryByText("Lecture schedule")).not.toBeInTheDocument()
  })

  it("filters a mixed-keyword science article consistently across localized responses", () => {
    const russianTitle = "ГУУ вошёл в топ-20 лучших университетов страны"
    const englishTitle = "GUU ranks among the country's top 20 universities"
    const russianContent =
      "Научных публикаций стало больше; гранты и стипендии поддерживают исследования."
    const englishContent = "Research publications helped raise the result."
    const article: NewsItem = {
      ...NEWS[0]!,
      id: "bilingual-science",
      title: russianTitle,
      content: russianContent,
      title_en: englishTitle,
      content_en: englishContent,
    }

    state.debounced.current = ""
    state.url.current = { params: { q: "", cat: "science", sort: "newest" } }

    for (const localized of [
      { language: "ru", title: russianTitle, content: russianContent },
      { language: "en", title: englishTitle, content: englishContent },
    ]) {
      state.language.current = localized.language
      state.query.current = {
        ...state.query.current,
        news: [{ ...article, title: localized.title, content: localized.content }],
      }
      const view = renderFeature()

      expect(screen.getByTestId("news-list")).toHaveAttribute("data-count", "1")
      expect(screen.getByText(localized.title)).toBeInTheDocument()
      view.unmount()
    }

    expect(state.query.current.fetchNextPage).toHaveBeenCalled()
  })

  it("filters by an inferred non-saved category", () => {
    state.debounced.current = ""
    state.url.current = { params: { q: "", cat: "sport", sort: "newest" } }
    renderFeature()

    expect(screen.getByTestId("news-list")).toHaveAttribute("data-count", "1")
    expect(screen.getByText("Campus update")).toBeInTheDocument()
    expect(state.query.current.fetchNextPage).toHaveBeenCalledOnce()
  })

  it("matches a query found only in the English content", () => {
    state.debounced.current = "competition"
    state.url.current = { params: { q: "competition", cat: "all", sort: "newest" } }

    renderFeature()

    expect(screen.getByTestId("news-list")).toHaveAttribute("data-count", "1")
    expect(screen.getByText("Campus update")).toBeInTheDocument()
  })

  it("orders multiple unfiltered items by popularity", () => {
    state.url.current = { params: { q: "", cat: "all", sort: "popular" } }

    renderFeature()

    const content = screen.getByTestId("news-list").textContent ?? ""
    expect(content.indexOf("Campus update")).toBeLessThan(content.indexOf("Lecture schedule"))
  })

  it("treats missing popularity counters as zero on both comparator sides", () => {
    state.url.current = { params: { q: "", cat: "all", sort: "popular" } }
    const firstWithoutLikes: NewsItem = { ...NEWS[0]! }
    const secondWithoutLikes: NewsItem = { ...NEWS[1]! }
    delete firstWithoutLikes.likes_count
    delete secondWithoutLikes.likes_count
    state.query.current = {
      ...state.query.current,
      news: [
        { ...firstWithoutLikes, id: "missing-a" },
        { ...secondWithoutLikes, id: "missing-b" },
      ],
    }

    renderFeature()

    expect(screen.getByTestId("news-list")).toHaveAttribute("data-count", "2")
  })

  describe("list height hold across filter changes", () => {
    const lastHoldCall = () => stableHeight.calls.at(-1) as [{ current: unknown }, string, boolean]

    it("keys the hold by category, sort and trimmed search around the list", () => {
      state.debounced.current = "  sports "
      state.url.current = { params: { q: "sports", cat: "sport", sort: "popular" } }
      renderFeature()

      const [ref, resetKey] = lastHoldCall()
      expect(resetKey).toBe("sport|popular|sports")
      expect(ref.current).toBe(screen.getByTestId("news-list").parentElement)
    })

    it.each([
      ["a refetch", { isFetching: true, hasNextPage: false }, "all", true],
      ["a narrowed list with more pages", { hasNextPage: true }, "sport", true],
      ["an unfiltered list with more pages", { hasNextPage: true }, "all", false],
      ["a narrowed complete list", { hasNextPage: false }, "sport", false],
    ])("settles during %s", (_label, flags, cat, settling) => {
      state.query.current = { ...state.query.current, ...flags }
      state.url.current = { params: { q: "", cat, sort: "newest" } }
      renderFeature()
      expect(lastHoldCall()[2]).toBe(settling)
    })

    it("applies the held floor to the list container only while one is returned", () => {
      stableHeight.value = 480
      const { unmount } = renderFeature()
      expect(screen.getByTestId("news-list").parentElement).toHaveStyle({ minHeight: "480px" })
      unmount()

      stableHeight.value = undefined
      renderFeature()
      expect(screen.getByTestId("news-list").parentElement?.style.minHeight).toBe("")
    })
  })
})
