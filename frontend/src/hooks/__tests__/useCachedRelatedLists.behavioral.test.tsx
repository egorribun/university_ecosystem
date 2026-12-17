import { useLayoutEffect, useRef, type PropsWithChildren } from "react"
import { renderToString } from "react-dom/server"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, renderHook, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  acceptBrowserSessionGeneration,
  invalidateSessionEpoch,
  isCurrentBrowserSession,
} from "@/stores/sessionEpoch"
import { useCachedRelatedLists } from "../useCachedRelatedLists"

interface CachedListItem {
  id: string
  title: string
}

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
}

function makePage(id: string, title: string) {
  return {
    pages: [{ items: [{ id, title }] }],
    pageParams: [null],
  }
}

function createWrapper(client: QueryClient) {
  return function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function CachedTitlesProbe({ root }: { root: "news" | "events" }) {
  const entries = useCachedRelatedLists<CachedListItem>(root)
  const titles = entries
    .flatMap(([, data]) => data?.pages ?? [])
    .flatMap((page) => page.items ?? [])
    .map((item) => item.title)
  return <output aria-label="Cached titles">{titles.join(",")}</output>
}

beforeEach(() => {
  localStorage.clear()
  acceptBrowserSessionGeneration()
})

afterEach(() => {
  localStorage.clear()
  acceptBrowserSessionGeneration()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("useCachedRelatedLists behavioral guarantees", () => {
  it("reads cached lists during server rendering when window is unavailable", () => {
    const client = makeClient()
    client.setQueryData(["news", "list", "ssr"], makePage("ssr-1", "Server Story"))
    localStorage.setItem(
      "ecosystem.session.generation.v1",
      JSON.stringify({ nonce: "other-tab-nonce", hash: "other-account-hash" })
    )
    expect(isCurrentBrowserSession()).toBe(false)

    vi.stubGlobal("window", undefined)
    try {
      expect(typeof window).toBe("undefined")
      const markup = renderToString(
        <QueryClientProvider client={client}>
          <CachedTitlesProbe root="news" />
        </QueryClientProvider>
      )
      expect(markup).toContain("Server Story")
    } finally {
      vi.unstubAllGlobals()
      client.clear()
    }
  })

  it("updates the snapshot when a cached query key changes while retaining the same data object", () => {
    const client = makeClient()
    const sharedData = makePage("shared-1", "Shared Story")
    client.setQueryData(["news", "list", "first"], sharedData)

    function SwapKeyDuringLayoutProbe() {
      const entries = useCachedRelatedLists<CachedListItem>("news")
      const swappedRef = useRef(false)
      useLayoutEffect(() => {
        if (swappedRef.current) return
        swappedRef.current = true
        client.removeQueries({ queryKey: ["news", "list", "first"] })
        client.setQueryData(["news", "list", "second"], sharedData)
      }, [])
      return (
        <output aria-label="Cached keys">
          {entries.map(([queryKey]) => JSON.stringify(queryKey)).join("|")}
        </output>
      )
    }

    const view = render(
      <QueryClientProvider client={client}>
        <SwapKeyDuringLayoutProbe />
      </QueryClientProvider>
    )
    try {
      expect(screen.getByLabelText("Cached keys").textContent).toBe(
        JSON.stringify(["news", "list", "second"])
      )
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("ignores cache notifications for other roots and non-list keys without polling queries", () => {
    const client = makeClient()
    const { result, unmount } = renderHook(() => useCachedRelatedLists<CachedListItem>("news"), {
      wrapper: createWrapper(client),
    })
    const getQueriesDataSpy = vi.spyOn(client, "getQueriesData")
    try {
      act(() => {
        client.setQueryData(["events", "list", "account-a"], makePage("e1", "Event List"))
      })
      expect(getQueriesDataSpy).not.toHaveBeenCalled()

      act(() => {
        client.setQueryData(["news", "detail", "42"], { id: "42", title: "News Detail" })
      })
      expect(getQueriesDataSpy).not.toHaveBeenCalled()

      act(() => {
        client.setQueryData(["unrelated"], { value: 1 })
      })
      expect(getQueriesDataSpy).not.toHaveBeenCalled()
      expect(result.current).toEqual([])

      act(() => {
        client.setQueryData(["news", "list", "account-a"], makePage("n1", "Matching News"))
      })
      expect(getQueriesDataSpy).toHaveBeenCalled()
      expect(result.current).toHaveLength(1)
    } finally {
      unmount()
      client.clear()
    }
  })

  it("unsubscribes from session identity updates on unmount", async () => {
    const client = makeClient()
    const { unmount } = renderHook(() => useCachedRelatedLists<CachedListItem>("news"), {
      wrapper: createWrapper(client),
    })
    unmount()

    const getQueriesDataSpy = vi.spyOn(client, "getQueriesData")
    try {
      invalidateSessionEpoch()
      window.dispatchEvent(new StorageEvent("storage", { key: "ecosystem.session.generation.v1" }))
      await Promise.resolve()

      expect(getQueriesDataSpy).not.toHaveBeenCalled()
    } finally {
      client.clear()
    }
  })

  it("rebinds the store when root or QueryClient provider changes", () => {
    const clientA = makeClient()
    const clientB = makeClient()
    clientA.setQueryData(["news", "list", "a"], makePage("n-a", "News A"))
    clientA.setQueryData(["events", "list", "a"], makePage("e-a", "Event A"))
    clientB.setQueryData(["events", "list", "b"], makePage("e-b", "Event B"))

    const view = render(
      <QueryClientProvider client={clientA}>
        <CachedTitlesProbe root="news" />
      </QueryClientProvider>
    )
    try {
      expect(screen.getByLabelText("Cached titles").textContent).toBe("News A")

      view.rerender(
        <QueryClientProvider client={clientA}>
          <CachedTitlesProbe root="events" />
        </QueryClientProvider>
      )
      expect(screen.getByLabelText("Cached titles").textContent).toBe("Event A")

      view.rerender(
        <QueryClientProvider client={clientB}>
          <CachedTitlesProbe root="events" />
        </QueryClientProvider>
      )
      expect(screen.getByLabelText("Cached titles").textContent).toBe("Event B")

      act(() => {
        clientB.setQueryData(["events", "list", "b"], makePage("e-b", "Event B Updated"))
      })
      expect(screen.getByLabelText("Cached titles").textContent).toBe("Event B Updated")
    } finally {
      view.unmount()
      clientA.clear()
      clientB.clear()
    }
  })
})
