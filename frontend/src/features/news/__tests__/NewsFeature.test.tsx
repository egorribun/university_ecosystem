import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { NewsItem } from "@/api/news"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

type NewsURLParams = {
  q?: string
  cat?: string
  sort?: "newest" | "popular"
}

const { state, mockResetEtagCache } = vi.hoisted(() => ({
  state: {
    user: { role: "admin" } as { id?: string; role: string } | null,
    language: "en",
    isOnline: true,
    bookmarks: new Set<string>(),
    urlParams: {} as NewsURLParams,
    setParam: vi.fn(),
    setParams: vi.fn(),
    query: {
      news: [] as NewsItem[],
      queryKey: ["news", "list", { language: "en", limit: 12 }] as readonly unknown[],
      isPending: false,
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
    },
  },
  mockResetEtagCache: vi.fn(),
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: state.user }),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: state.language }),
}))

vi.mock("@/hooks/useOnlineStatus", () => ({
  useOnlineStatus: () => state.isOnline,
}))

vi.mock("@/hooks/useBookmarks", () => ({
  useBookmarks: () => ({
    bookmarks: state.bookmarks,
    bookmarkCount: state.bookmarks.size,
  }),
}))

vi.mock("@/hooks/useNewsKeyboardNav", () => ({
  useNewsKeyboardNav: () => ({
    activeIndex: -1,
    registerRef: vi.fn(),
  }),
}))

vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({
    params: state.urlParams,
    setParam: state.setParam,
    setParams: state.setParams,
  }),
}))

vi.mock("@/api/hooks/news", () => ({
  useNewsListQuery: () => state.query,
}))

vi.mock("@/api/client", () => ({
  resetEtagCache: mockResetEtagCache,
}))

vi.mock("@/components/news/NewsCard", () => ({
  default: ({
    title,
    content,
    onChange,
  }: {
    title: string
    content: string
    onChange?: () => void
  }) => (
    <article>
      <h3>{title}</h3>
      <p>{content}</p>
      <button type="button" onClick={onChange}>
        refresh-{title}
      </button>
    </article>
  ),
}))

vi.mock("@/features/news/components/NewsShortcutsOverlay", () => ({
  NewsShortcutsOverlay: () => null,
}))

import { NewsFeature } from "@/features/news/NewsFeature"

const ARTICLES: NewsItem[] = [
  {
    id: "article-chemistry",
    title: "Chemistry Lecture",
    content: "Room 201 update",
    title_en: null,
    content_en: null,
    created_at: "2026-03-10T09:00:00Z",
    likes_count: 2,
  },
  {
    id: "article-library",
    title: "Weekly Digest",
    content: "Library Renovation",
    title_en: null,
    content_en: null,
    created_at: "2026-03-09T09:00:00Z",
    likes_count: 20,
  },
]

const activeClients: QueryClient[] = []

function renderNewsFeature(client = new QueryClient()) {
  activeClients.push(client)
  const i18n = createLazyI18n({ news: enNews, common: enCommon, schedule: enSchedule })
  const view = render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>
        <NewsFeature />
      </QueryClientProvider>
    </I18nextProvider>
  )
  return { ...view, client, i18n }
}

beforeEach(() => {
  state.user = { role: "admin" }
  state.language = "en"
  state.isOnline = true
  state.bookmarks = new Set()
  state.urlParams = {}
  state.setParam = vi.fn()
  state.setParams = vi.fn()
  state.query = {
    news: ARTICLES,
    queryKey: ["news", "list", { language: "en", limit: 12 }],
    isPending: false,
    isLoading: false,
    isError: false,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    fetchNextPage: vi.fn(),
  }
  mockResetEtagCache.mockReset()
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return []
      }
    }
  )
})

afterEach(() => {
  cleanup()
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("NewsFeature", () => {
  it("keeps the create dialog closed initially, lets admins open it from the empty list, and closes on cancel", () => {
    state.user = { role: "admin" }
    state.query = { ...state.query, news: [], hasNextPage: false }

    renderNewsFeature()

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    const addButtons = screen.getAllByRole("button", { name: enNews.actions.add })
    expect(addButtons).toHaveLength(2)
    const emptyStateAddButton = addButtons.find((button) => button.closest("header") === null)
    expect(emptyStateAddButton).toBeDefined()

    fireEvent.click(emptyStateAddButton!)
    expect(screen.getByRole("dialog")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: enCommon.buttons.cancel }))
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("clears the search and the category, and keeps the order, from the empty list", () => {
    state.urlParams = { q: "no such news", cat: "education", sort: "popular" }

    renderNewsFeature()
    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }))

    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({ q: "", cat: undefined })
    expect(screen.getByRole("button", { name: enNews.categories.all })).toHaveFocus()
  })

  it("hides the empty-list create action for non-admin users", () => {
    state.user = { role: "student" }
    state.query = { ...state.query, news: [], hasNextPage: false }

    renderNewsFeature()

    expect(screen.getByText(enNews.states.empty)).toBeInTheDocument()
    expect(screen.queryAllByRole("button", { name: enNews.actions.add })).toHaveLength(0)
  })

  it("uses the latest URL setter when updating category, sort mode, and search query", () => {
    const initialSetParam = vi.fn()
    const updatedSetParam = vi.fn()
    state.setParam = initialSetParam

    const { rerender, client, i18n } = renderNewsFeature()

    state.setParam = updatedSetParam
    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <NewsFeature />
        </QueryClientProvider>
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: enNews.categories.education }))
    fireEvent.click(
      screen.getByRole("button", { name: `${enNews.sort.label}: ${enNews.sort.newest}` })
    )
    fireEvent.change(screen.getByRole("textbox", { name: enNews.search.placeholder }), {
      target: { value: "campus" },
    })

    expect(initialSetParam).not.toHaveBeenCalled()
    expect(updatedSetParam).toHaveBeenCalledWith("cat", "education")
    expect(updatedSetParam).toHaveBeenCalledWith("sort", "popular")
    expect(updatedSetParam).toHaveBeenCalledWith("q", "campus")
  })

  it("invalidates the latest queryKey on manual retry after language changes", () => {
    const client = new QueryClient()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    const initialKey = ["news", "list", { language: "en", limit: 12 }] as const
    const updatedKey = ["news", "list", { language: "ru", limit: 12 }] as const

    state.query = {
      ...state.query,
      news: [],
      isError: true,
      queryKey: initialKey,
    }

    const { rerender, i18n } = renderNewsFeature(client)

    state.language = "ru"
    state.query = {
      ...state.query,
      news: [],
      isError: true,
      queryKey: updatedKey,
    }

    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <NewsFeature />
        </QueryClientProvider>
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: enCommon.statuses.tryAgain }))

    expect(mockResetEtagCache).toHaveBeenCalledOnce()
    expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: ["news"] })
  })

  it("invalidates every news query when a card requests a refresh", () => {
    const client = new QueryClient()
    const listKey = ["news", "list", { language: "en", limit: 12 }] as const
    const dashboardKey = ["news", "list", { language: "en", limit: 5 }] as const
    const articleKey = ["news", "article-chemistry", "en"] as const
    client.setQueryData(listKey, { pages: [] })
    client.setQueryData(dashboardKey, { pages: [] })
    client.setQueryData(articleKey, ARTICLES[0])
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    renderNewsFeature(client)
    fireEvent.click(screen.getByRole("button", { name: "refresh-Chemistry Lecture" }))

    expect(mockResetEtagCache).toHaveBeenCalledOnce()
    expect(invalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: ["news"] })
    expect(client.getQueryState(listKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(dashboardKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(articleKey)?.isInvalidated).toBe(true)
  })

  it("treats whitespace-only search as unfiltered and avoids loading extra pages", () => {
    state.urlParams = { q: "   ", cat: "all", sort: "newest" }
    state.query = { ...state.query, hasNextPage: true }

    renderNewsFeature()

    expect(screen.getByRole("heading", { name: "Chemistry Lecture" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Weekly Digest" })).toBeInTheDocument()
    expect(state.query.fetchNextPage).not.toHaveBeenCalled()
  })

  it("matches case-insensitively on primary title alone and fetches remaining pages", () => {
    state.urlParams = { q: "CHEMISTRY", cat: "all", sort: "newest" }
    state.query = { ...state.query, hasNextPage: true }

    renderNewsFeature()

    expect(screen.getByRole("heading", { name: "Chemistry Lecture" })).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Weekly Digest" })).not.toBeInTheDocument()
    expect(state.query.fetchNextPage).toHaveBeenCalledOnce()
  })

  it("matches case-insensitively on primary content alone", () => {
    state.urlParams = { q: "RENOVATION", cat: "all", sort: "newest" }

    renderNewsFeature()

    expect(screen.getByRole("heading", { name: "Weekly Digest" })).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Chemistry Lecture" })).not.toBeInTheDocument()
  })

  it.each(["Digest ", "  Digest  "])(
    "matches articles when the search query %j has surrounding whitespace",
    (query) => {
      state.urlParams = { q: query, cat: "all", sort: "newest" }

      renderNewsFeature()

      expect(screen.getByRole("heading", { name: "Weekly Digest" })).toBeInTheDocument()
      expect(screen.queryByRole("heading", { name: "Chemistry Lecture" })).not.toBeInTheDocument()
    }
  )

  it("filters to bookmarked articles when the saved category is active without a search query", () => {
    state.bookmarks = new Set(["article-library"])
    state.urlParams = { q: "", cat: "saved", sort: "newest" }

    renderNewsFeature()

    expect(screen.getByRole("heading", { name: "Weekly Digest" })).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Chemistry Lecture" })).not.toBeInTheDocument()
  })

  it("preserves newest feed order instead of sorting by likes when sort mode is newest", () => {
    state.urlParams = { q: "", cat: "all", sort: "newest" }

    renderNewsFeature()

    const headings = screen.getAllByRole("heading", { level: 3 })
    expect(headings.map((heading) => heading.textContent)).toEqual([
      "Chemistry Lecture",
      "Weekly Digest",
    ])
  })

  it("restores the original newest article order after switching to popular sort and back without mutating cached news", () => {
    const cachedNews = [...ARTICLES]
    state.query = { ...state.query, news: cachedNews }
    state.urlParams = { q: "", cat: "all", sort: "popular" }

    const { rerender, client, i18n } = renderNewsFeature()

    expect(
      screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)
    ).toEqual(["Weekly Digest", "Chemistry Lecture"])

    state.urlParams = { q: "", cat: "all", sort: "newest" }
    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <NewsFeature />
        </QueryClientProvider>
      </I18nextProvider>
    )

    expect(
      screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)
    ).toEqual(["Chemistry Lecture", "Weekly Digest"])
  })

  it("closes the create dialog and discards its draft when switching from admin to student", () => {
    state.user = { id: "admin-1", role: "admin" }
    const { rerender, client, i18n } = renderNewsFeature()

    fireEvent.click(screen.getByRole("button", { name: enNews.actions.add }))
    const dialog = screen.getByRole("dialog", { name: enNews.dialogs.create.title })
    const titleInput = within(dialog).getByLabelText(/^Title\s*\*?$/u)
    fireEvent.change(titleInput, { target: { value: "Admin draft title" } })
    expect(titleInput).toHaveValue("Admin draft title")

    state.user = { id: "student-1", role: "student" }
    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <NewsFeature />
        </QueryClientProvider>
      </I18nextProvider>
    )

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue("Admin draft title")).not.toBeInTheDocument()
  })

  it("closes the create dialog and discards its draft when switching from one admin to another", () => {
    state.user = { id: "admin-1", role: "admin" }
    const { rerender, client, i18n } = renderNewsFeature()

    fireEvent.click(screen.getByRole("button", { name: enNews.actions.add }))
    const dialog = screen.getByRole("dialog", { name: enNews.dialogs.create.title })
    const titleInput = within(dialog).getByLabelText(/^Title\s*\*?$/u)
    fireEvent.change(titleInput, { target: { value: "Admin draft title" } })
    expect(titleInput).toHaveValue("Admin draft title")

    state.user = { id: "admin-2", role: "admin" }
    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <NewsFeature />
        </QueryClientProvider>
      </I18nextProvider>
    )

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue("Admin draft title")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: enNews.actions.add }))
    const reopenedDialog = screen.getByRole("dialog", { name: enNews.dialogs.create.title })
    expect(within(reopenedDialog).getByLabelText(/^Title\s*\*?$/u)).toHaveValue("")
  })
})
