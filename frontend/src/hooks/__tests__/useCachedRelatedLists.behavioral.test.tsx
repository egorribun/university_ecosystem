import { useLayoutEffect, useRef } from "react"
import { renderToString } from "react-dom/server"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen } from "@testing-library/react"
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

  it("reads the cache again only for list events of its own root", () => {
    const client = makeClient()
    const view = render(
      <QueryClientProvider client={client}>
        <CachedTitlesProbe root="news" />
      </QueryClientProvider>
    )
    const readQueries = vi.spyOn(client, "getQueriesData")
    try {
      act(() => {
        client.setQueryData(["news", "detail", "n-1"], makePage("n-1", "Detail"))
        client.setQueryData(["events", "list", "e-1"], makePage("e-1", "Event"))
        client.setQueryData(["users", "me"], makePage("u-1", "Me"))
      })
      expect(readQueries).not.toHaveBeenCalled()
      expect(screen.getByLabelText("Cached titles").textContent).toBe("")

      act(() => {
        client.setQueryData(["news", "list", "n-1"], makePage("n-1", "Listed"))
      })
      expect(readQueries).toHaveBeenCalled()
      expect(screen.getByLabelText("Cached titles").textContent).toBe("Listed")
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("stops following session changes once the component unmounts", async () => {
    const client = makeClient()
    client.setQueryData(["news", "list", "n-1"], makePage("n-1", "Listed"))
    const view = render(
      <QueryClientProvider client={client}>
        <CachedTitlesProbe root="news" />
      </QueryClientProvider>
    )
    const readQueries = vi.spyOn(client, "getQueriesData")
    try {
      await act(async () => {
        invalidateSessionEpoch()
      })
      expect(readQueries).toHaveBeenCalled()

      view.unmount()
      readQueries.mockClear()
      await act(async () => {
        invalidateSessionEpoch()
      })
      expect(readQueries).not.toHaveBeenCalled()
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
