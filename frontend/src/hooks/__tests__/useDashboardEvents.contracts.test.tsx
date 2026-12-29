import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderHook, waitFor } from "@testing-library/react"
import { createInstance } from "i18next"
import type { PropsWithChildren } from "react"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }))

vi.mock("@/api/client", () => ({ default: { get: mockGet } }))

import { etagCache } from "@/api/interceptors/etagCache"
import {
  createDashboardEventsQueryKey,
  createDashboardEventsQueryOptions,
  prefetchDashboardEvents,
  useDashboardEvents,
} from "@/hooks/useDashboardEvents"
import type { Event } from "@/types/Event"

const ruEventsKey = createDashboardEventsQueryKey("ru")

const makeEvent = (id: string): Event => ({
  id,
  title: id,
  starts_at: "2026-01-15T10:00:00.000Z",
  ends_at: "2026-01-15T11:00:00.000Z",
  created_at: "2026-01-01T00:00:00.000Z",
  created_by: "owner-1",
  is_active: true,
  is_registered: false,
})

describe("useDashboardEvents contracts", () => {
  beforeEach(() => {
    mockGet.mockReset()
    etagCache.clear()
    localStorage.clear()
    globalThis.__ssrLangGetter__ = undefined
  })

  afterEach(() => {
    etagCache.clear()
    localStorage.clear()
    globalThis.__ssrLangGetter__ = undefined
  })

  it("does not fall back to Russian cached events when an English request fails", async () => {
    const client = new QueryClient()
    client.setQueryData(ruEventsKey, { items: [makeEvent("ru-only")] })
    const options = createDashboardEventsQueryOptions(client, "en")
    const failure = new Error("english events failed")
    mockGet.mockRejectedValueOnce(failure)

    await expect(
      options.queryFn({
        client,
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
      })
    ).rejects.toBe(failure)
  })

  it("evicts only the English ETag entry when a 304 arrives without English cached events", async () => {
    const client = new QueryClient()
    client.setQueryData(ruEventsKey, { items: [makeEvent("ru-only")] })
    etagCache.set("dashboard:events:ru", '"ru-etag"')
    etagCache.set("dashboard:events:en", '"en-etag"')
    const options = createDashboardEventsQueryOptions(client, "en")
    mockGet.mockResolvedValueOnce({ status: 304, data: undefined })

    await expect(
      options.queryFn({
        client,
        queryKey: options.queryKey,
        signal: new AbortController().signal,
        meta: undefined,
      })
    ).rejects.toThrow("304 Not Modified")

    expect(etagCache.get("dashboard:events:en")).toBeUndefined()
    expect(etagCache.get("dashboard:events:ru")).toBe('"ru-etag"')
  })

  it("uses the explicit language argument even when the SSR language getter returns another language", async () => {
    globalThis.__ssrLangGetter__ = () => "ru"
    const client = new QueryClient()
    const options = createDashboardEventsQueryOptions(client, "en")
    mockGet.mockResolvedValueOnce({ status: 200, data: { items: [makeEvent("en-explicit")] } })

    expect(options.queryKey).toEqual(["dashboard", "events", "en"])
    await options.queryFn({
      client,
      queryKey: options.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    })
    expect(mockGet).toHaveBeenCalledWith(
      "/events",
      expect.objectContaining({
        params: { is_active: true, limit: 50, lang: "en" },
        etagCacheKey: "dashboard:events:en",
      })
    )
  })

  it("falls back to resolveLoaderLang when SSR language getter and i18n language are unset", async () => {
    localStorage.setItem("ue:language", "en")
    const bareI18n = createInstance({
      initAsync: false,
      react: { useSuspense: false },
      resources: {},
    })
    void bareI18n.init()
    bareI18n.language = ""
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: PropsWithChildren) => (
      <I18nextProvider i18n={bareI18n}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </I18nextProvider>
    )
    mockGet.mockResolvedValueOnce({ status: 200, data: { items: [makeEvent("en-loader")] } })

    const { result } = renderHook(() => useDashboardEvents(), { wrapper })

    await waitFor(() => expect(result.current.data?.[0]?.id).toBe("en-loader"))
    expect(mockGet).toHaveBeenCalledWith(
      "/events",
      expect.objectContaining({
        params: { is_active: true, limit: 50, lang: "en" },
        etagCacheKey: "dashboard:events:en",
      })
    )
  })

  it("prefetches events using the explicit language when storage is blocked and SSR language is unset", async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked")
    })
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const event = makeEvent("en-prefetch")
      mockGet.mockResolvedValueOnce({ status: 200, data: { items: [event] } })

      await prefetchDashboardEvents(client, "en")

      expect(mockGet).toHaveBeenCalledWith(
        "/events",
        expect.objectContaining({
          params: expect.objectContaining({ lang: "en" }),
        })
      )
      expect(client.getQueryData(["dashboard", "events", "en"])).toEqual({
        items: [
          {
            id: event.id,
            title: event.title,
            starts_at: event.starts_at,
            ends_at: event.ends_at,
          },
        ],
      })
    } finally {
      getItemSpy.mockRestore()
    }
  })
})
