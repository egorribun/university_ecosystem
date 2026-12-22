// @vitest-environment node

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToString } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

import { useEventsListQuery, useMyEventsQuery } from "@/api/hooks/events"
import { newsListQueryKey, prefetchNewsListQuery, useNewsListQuery } from "@/api/hooks/news"
import { useAuthStore } from "@/stores/useAuthStore"
import { StorageItem } from "@/utils/storage"

type SdkModule = typeof import("@/api/generated/sdk.gen")

const sdk = vi.hoisted(() => ({ newsList: vi.fn() }))
vi.mock("@/api/generated/sdk.gen", async (importOriginal) => ({
  ...(await importOriginal<SdkModule>()),
  newsListApiV1NewsGet: sdk.newsList,
}))

afterEach(() => {
  useAuthStore.setState({ user: null, loading: true })
  vi.restoreAllMocks()
})

const OfflineFallbackProbe = () => {
  const news = useNewsListQuery({ language: "en" })
  const events = useEventsListQuery({ language: "en" })
  const myEvents = useMyEventsQuery({ language: "en", userId: null })

  return <span>{`${news.news.length}:${events.events.length}:${String(myEvents.data)}`}</span>
}

describe("offline query fallbacks during SSR", () => {
  it("renders without touching browser-only storage", () => {
    const storageGet = vi.spyOn(StorageItem.prototype, "get")
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })

    try {
      expect(
        renderToString(
          <QueryClientProvider client={queryClient}>
            <OfflineFallbackProbe />
          </QueryClientProvider>
        )
      ).toContain("0:0:undefined")
      expect(storageGet).not.toHaveBeenCalled()
    } finally {
      storageGet.mockRestore()
    }
  })

  it("renders the credentialed feed identity and a loading state for a signed-out visitor", () => {
    // The server never reads the visitor's session, so it cannot pick the public list.
    useAuthStore.setState({ user: null, loading: false })
    const IdentityProbe = () => {
      const news = useNewsListQuery({ language: "en" })
      return <span>{`${String(news.queryKey[1])}:${String(news.isLoading)}`}</span>
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    expect(
      renderToString(
        <QueryClientProvider client={queryClient}>
          <IdentityProbe />
        </QueryClientProvider>
      )
    ).toContain("list:true")
  })

  it("prefetches the news feed for the server render, which has no browser session", async () => {
    sdk.newsList.mockResolvedValue({
      status: 200,
      data: { items: [], has_more: false, next_cursor: null },
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const filters = { language: "en", limit: 12 }

    await prefetchNewsListQuery(queryClient, filters)

    expect(sdk.newsList).toHaveBeenCalledOnce()
    expect(queryClient.getQueryState(newsListQueryKey(filters))?.status).toBe("success")
    expect(queryClient.getQueryData(newsListQueryKey(filters))).toMatchObject({
      pages: [{ items: [], has_more: false, next_cursor: null }],
    })
  })
})
