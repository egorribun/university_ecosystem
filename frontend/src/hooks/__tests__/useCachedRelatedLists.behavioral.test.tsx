import { useLayoutEffect, useRef } from "react"
import { createRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { acceptBrowserSessionGeneration, isCurrentBrowserSession } from "@/stores/sessionEpoch"
import { isReleased } from "@/tests/helpers/garbageCollection"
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

// A bare root: Testing Library keeps its mounted roots until the test ends, which
// would hold the client whether or not the hook let go of it.
function mountAndUnmountWatchingClient(): WeakRef<object> {
  const client = makeClient()
  client.setQueryData(["news", "list", "n-1"], makePage("n-1", "Listed"))
  const root = createRoot(document.createElement("div"))
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <CachedTitlesProbe root="news" />
      </QueryClientProvider>
    )
  })
  act(() => root.unmount())
  return new WeakRef(client)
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

  it("hides the cached lists while another tab owns the session and shows them again afterwards", async () => {
    const generationKey = "ecosystem.session.generation.v1"
    const client = makeClient()
    client.setQueryData(["news", "list", "n-1"], makePage("n-1", "Listed"))
    const view = render(
      <QueryClientProvider client={client}>
        <CachedTitlesProbe root="news" />
      </QueryClientProvider>
    )
    try {
      expect(screen.getByLabelText("Cached titles").textContent).toBe("Listed")

      const ownMarker = localStorage.getItem(generationKey)
      localStorage.setItem(generationKey, JSON.stringify({ nonce: "other-tab", hash: "other" }))
      await act(async () => {
        window.dispatchEvent(new StorageEvent("storage", { key: generationKey }))
      })
      expect(screen.getByLabelText("Cached titles").textContent).toBe("")

      if (ownMarker === null) localStorage.removeItem(generationKey)
      else localStorage.setItem(generationKey, ownMarker)
      await act(async () => {
        window.dispatchEvent(new StorageEvent("storage", { key: generationKey }))
      })
      expect(screen.getByLabelText("Cached titles").textContent).toBe("Listed")
    } finally {
      view.unmount()
      client.clear()
    }
  })

  it("follows the lists of its own root and releases the cache subscription on unmount", () => {
    const client = makeClient()
    const cache = client.getQueryCache()
    const view = render(
      <QueryClientProvider client={client}>
        <CachedTitlesProbe root="news" />
      </QueryClientProvider>
    )
    expect(cache.hasListeners()).toBe(true)

    act(() => {
      client.setQueryData(["events", "list", "e-1"], makePage("e-1", "Event"))
    })
    expect(screen.getByLabelText("Cached titles").textContent).toBe("")
    act(() => {
      client.setQueryData(["news", "list", "n-1"], makePage("n-1", "Listed"))
    })
    expect(screen.getByLabelText("Cached titles").textContent).toBe("Listed")

    view.unmount()
    expect(cache.hasListeners()).toBe(false)
    client.clear()
  })

  it("lets go of the QueryClient once the component that read it has unmounted", async () => {
    expect(await isReleased(mountAndUnmountWatchingClient())).toBe(true)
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
