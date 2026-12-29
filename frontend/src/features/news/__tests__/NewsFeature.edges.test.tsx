import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { NewsItem } from "@/api/news"
import enCommon from "@/i18n/locales/en/common.json"
import enNews from "@/i18n/locales/en/news.json"
import enSchedule from "@/i18n/locales/en/schedule.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

const {
  mockResetEtagCache,
  mockFetchNextPage,
  mockRegisterRef,
  mockSetParam,
  mockSetParams,
  emptyBookmarks,
  emptyParams,
  emptyNews,
} = vi.hoisted(() => ({
  mockResetEtagCache: vi.fn(),
  mockFetchNextPage: vi.fn(),
  mockRegisterRef: vi.fn(),
  mockSetParam: vi.fn(),
  mockSetParams: vi.fn(),
  emptyBookmarks: new Set<string>(),
  emptyParams: {},
  emptyNews: [] as NewsItem[],
}))

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: { role: "student" } }),
}))

vi.mock("@/contexts/LanguageContext", () => ({
  useLanguage: () => ({ language: "en" }),
}))

vi.mock("@/hooks/useOnlineStatus", () => ({
  useOnlineStatus: () => true,
}))

vi.mock("@/hooks/useBookmarks", () => ({
  useBookmarks: () => ({
    bookmarks: emptyBookmarks,
    bookmarkCount: 0,
  }),
}))

vi.mock("@/hooks/useNewsKeyboardNav", () => ({
  useNewsKeyboardNav: () => ({
    activeIndex: -1,
    registerRef: mockRegisterRef,
  }),
}))

vi.mock("@/hooks/useURLState", () => ({
  useURLState: () => ({
    params: emptyParams,
    setParam: mockSetParam,
    setParams: mockSetParams,
  }),
}))

vi.mock("@/api/hooks/news", () => ({
  useNewsListQuery: () => ({
    news: emptyNews,
    isPending: false,
    isLoading: false,
    isError: true,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    fetchNextPage: mockFetchNextPage,
  }),
}))

vi.mock("@/api/client", () => ({
  resetEtagCache: mockResetEtagCache,
}))

vi.mock("@/components/news/NewsCard", () => ({
  default: () => null,
}))

vi.mock("@/features/news/components/NewsShortcutsOverlay", () => ({
  NewsShortcutsOverlay: () => null,
}))

import { NewsFeature } from "@/features/news/NewsFeature"

const activeClients: QueryClient[] = []

beforeEach(() => {
  mockResetEtagCache.mockReset()
  mockFetchNextPage.mockReset()
  mockRegisterRef.mockReset()
  mockSetParam.mockReset()
  mockSetParams.mockReset()
})

afterEach(() => {
  cleanup()
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
  vi.restoreAllMocks()
})

describe("NewsFeature edges", () => {
  it("invalidates the updated QueryClient on manual retry after the client changes", () => {
    const listKey = ["news", "list", { language: "en", limit: 12 }] as const
    const initialClient = new QueryClient()
    const updatedClient = new QueryClient()
    activeClients.push(initialClient, updatedClient)
    initialClient.setQueryData(listKey, { pages: [] })
    updatedClient.setQueryData(listKey, { pages: [] })
    const initialInvalidateSpy = vi.spyOn(initialClient, "invalidateQueries")
    const updatedInvalidateSpy = vi.spyOn(updatedClient, "invalidateQueries")
    const i18n = createLazyI18n({ news: enNews, common: enCommon, schedule: enSchedule })

    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={initialClient}>
          <NewsFeature />
        </QueryClientProvider>
      </I18nextProvider>
    )

    rerender(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={updatedClient}>
          <NewsFeature />
        </QueryClientProvider>
      </I18nextProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: enCommon.statuses.tryAgain }))

    expect(mockResetEtagCache).toHaveBeenCalledOnce()
    expect(initialInvalidateSpy).not.toHaveBeenCalled()
    expect(updatedInvalidateSpy).toHaveBeenCalledExactlyOnceWith({ queryKey: ["news"] })
    expect(initialClient.getQueryState(listKey)?.isInvalidated).toBe(false)
    expect(updatedClient.getQueryState(listKey)?.isInvalidated).toBe(true)
  })
})
