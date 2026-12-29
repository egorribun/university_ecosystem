import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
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

const state = vi.hoisted(() => ({
  user: { role: "student" } as { role: string } | null,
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
  resetEtagCache: vi.fn(),
}))
vi.mock("@/components/news/NewsCard", () => ({
  default: ({ title }: { title: string }) => <article>{title}</article>,
}))
vi.mock("@/features/news/components/NewsShortcutsOverlay", () => ({
  NewsShortcutsOverlay: () => null,
}))

import { NewsFeature } from "@/features/news/NewsFeature"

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
  state.user = { role: "student" }
  state.language = "en"
  state.isOnline = true
  state.bookmarks = new Set()
  state.urlParams = {}
  state.setParam = vi.fn()
  state.setParams = vi.fn()
  state.query = {
    news: [],
    queryKey: ["news", "list", { language: "en", limit: 12 }],
    isPending: false,
    isLoading: false,
    isError: false,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    fetchNextPage: vi.fn(),
  }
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

describe("NewsFeature contracts", () => {
  it.each([
    ["search only", { q: "missing", cat: "all" }, enNews.states.emptyFiltered],
    ["category only", { q: "", cat: "education" }, enNews.states.emptyFiltered],
    ["search inside saved", { q: "missing", cat: "saved" }, enNews.states.emptyFiltered],
    ["saved category only", { q: "", cat: "saved" }, enNews.states.emptySaved],
    ["whitespace search on all", { q: "   ", cat: "all" }, enNews.states.empty],
  ] as const)("maps %s to the matching empty-state heading", (_label, params, expectedHeading) => {
    state.urlParams = params

    renderNewsFeature()

    expect(screen.getByRole("heading", { name: expectedHeading })).toBeInTheDocument()
  })

  it("calls the latest setParams setter when resetting filters", () => {
    const initialSetParams = vi.fn()
    const updatedSetParams = vi.fn()
    state.setParams = initialSetParams
    state.urlParams = { q: "", cat: "saved" }

    const { rerender, client, i18n } = renderNewsFeature()

    state.setParams = updatedSetParams
    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <NewsFeature />
        </QueryClientProvider>
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: enSchedule.empty.resetFilters }))

    expect(initialSetParams).not.toHaveBeenCalled()
    expect(updatedSetParams).toHaveBeenCalledExactlyOnceWith({ q: "", cat: undefined })
  })
})
