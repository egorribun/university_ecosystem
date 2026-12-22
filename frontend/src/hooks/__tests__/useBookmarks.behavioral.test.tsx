// Behavioral tests for useBookmarks CRDT sync, BroadcastChannel, and storage persistence.
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { User } from "@/types/User"

const STORAGE_KEY = "news:bookmarks"
const CHANNEL_NAME = "ecosystem.news.bookmarks"

interface StoredBookmarkV2 {
  version: number
  items: Record<string, { bookmarked: boolean; clock: number; actor: string }>
}

function readStoredV2(key = STORAGE_KEY): StoredBookmarkV2 | null {
  const raw = localStorage.getItem(key)
  if (!raw) return null
  return JSON.parse(raw) as StoredBookmarkV2
}

async function withTrackedBroadcastChannels<T>(run: (channels: BroadcastChannel[]) => Promise<T>) {
  const NativeBroadcastChannel = globalThis.BroadcastChannel
  const createdChannels: BroadcastChannel[] = []
  class TrackedBroadcastChannel extends NativeBroadcastChannel {
    constructor(name: string) {
      super(name)
      createdChannels.push(this)
    }
  }
  vi.stubGlobal("BroadcastChannel", TrackedBroadcastChannel)
  try {
    return await run(createdChannels)
  } finally {
    for (const channel of createdChannels) channel.close()
    vi.unstubAllGlobals()
  }
}

async function withBroadcastChannelUnavailable<T>(run: () => Promise<T>) {
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      constructor() {
        throw new Error("unsupported")
      }
    }
  )
  try {
    return await run()
  } finally {
    vi.unstubAllGlobals()
  }
}

async function withRecoveredBroadcastChannel<T>(
  run: (enableBroadcastChannel: () => void) => Promise<T>
) {
  const NativeBroadcastChannel = globalThis.BroadcastChannel
  const createdChannels: BroadcastChannel[] = []
  class TrackedBroadcastChannel extends NativeBroadcastChannel {
    constructor(name: string) {
      super(name)
      createdChannels.push(this)
    }
  }
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      constructor() {
        throw new Error("temporarily unavailable")
      }
    }
  )
  try {
    return await run(() => {
      vi.stubGlobal("BroadcastChannel", TrackedBroadcastChannel)
    })
  } finally {
    for (const channel of createdChannels) channel.close()
    vi.unstubAllGlobals()
  }
}

async function withTransientFirstBroadcastChannelFailure<T>(run: () => Promise<T>) {
  const NativeBroadcastChannel = globalThis.BroadcastChannel
  const createdChannels: BroadcastChannel[] = []
  let attempts = 0
  class TransientBroadcastChannel extends NativeBroadcastChannel {
    constructor(name: string) {
      attempts += 1
      if (attempts === 1) {
        throw new Error("transient channel failure")
      }
      super(name)
      createdChannels.push(this)
    }
  }
  vi.stubGlobal("BroadcastChannel", TransientBroadcastChannel)
  try {
    return await run()
  } finally {
    for (const channel of createdChannels) channel.close()
    vi.unstubAllGlobals()
  }
}

function stubCryptoRandomUUID(factory: () => string) {
  const originalCrypto = globalThis.crypto
  vi.stubGlobal(
    "crypto",
    new Proxy(originalCrypto, {
      get(target, property, receiver) {
        if (property === "randomUUID") return factory
        const value = Reflect.get(target, property, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
  )
}

async function flushBroadcastChannel(publisher: BroadcastChannel, marker: string) {
  const probe = new BroadcastChannel(CHANNEL_NAME)
  try {
    const received = new Promise<void>((resolve) => {
      probe.onmessage = (event: MessageEvent<unknown>) => {
        if (event.data === marker) resolve()
      }
    })
    publisher.postMessage(marker)
    await received
  } finally {
    probe.close()
  }
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("useBookmarks behavioral guarantees", () => {
  it("rejects actor identifiers with invalid leading or trailing characters in storage and cross-tab sync", async () => {
    await withBroadcastChannelUnavailable(async () => {
      for (const badActor of ["!valid-actor", "valid-actor!", "a".repeat(129)]) {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            version: 2,
            items: {
              "rejected-item": { bookmarked: true, clock: 1, actor: badActor },
            },
          })
        )
        vi.resetModules()
        const tab = await import("../useBookmarks")
        const { result, unmount } = renderHook(() => tab.useBookmarks())
        try {
          expect(result.current.bookmarkCount).toBe(0)
          expect(result.current.isBookmarked("rejected-item")).toBe(false)
        } finally {
          unmount()
        }
      }
    })

    await withTrackedBroadcastChannels(async () => {
      localStorage.clear()
      vi.resetModules()
      const tab = await import("../useBookmarks")
      const { result, unmount } = renderHook(() => tab.useBookmarks())
      const publisher = new BroadcastChannel(CHANNEL_NAME)
      try {
        act(() => {
          publisher.postMessage({
            type: "bookmark-state",
            id: "bad-prefix",
            bookmarked: true,
            clock: 1,
            actor: "!remote-tab",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "bad-suffix",
            bookmarked: true,
            clock: 2,
            actor: "remote-tab!",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "valid-remote",
            bookmarked: true,
            clock: 3,
            actor: "remote-tab",
          })
        })

        await waitFor(() => expect(result.current.isBookmarked("valid-remote")).toBe(true))
        expect(result.current.isBookmarked("bad-prefix")).toBe(false)
        expect(result.current.isBookmarked("bad-suffix")).toBe(false)
        expect(result.current.bookmarkCount).toBe(1)
      } finally {
        publisher.close()
        unmount()
      }
    })
  })

  it("uses crypto.randomUUID when non-empty and falls back when randomUUID returns empty string", async () => {
    await withBroadcastChannelUnavailable(async () => {
      const uuid = "11111111-2222-4333-8444-555555555555"
      stubCryptoRandomUUID(() => uuid)
      vi.resetModules()
      const uuidTab = await import("../useBookmarks")
      const uuidView = renderHook(() => uuidTab.useBookmarks())
      try {
        act(() => uuidView.result.current.toggleBookmark("uuid-item"))
        expect(readStoredV2()?.items["uuid-item"]?.actor).toBe(uuid)
      } finally {
        uuidView.unmount()
      }

      localStorage.clear()
      stubCryptoRandomUUID(() => "")
      vi.spyOn(Math, "random").mockReturnValue(0.25)
      vi.resetModules()
      const emptyTab = await import("../useBookmarks")
      const emptyView = renderHook(() => emptyTab.useBookmarks())
      try {
        act(() => emptyView.result.current.toggleBookmark("empty-uuid-item"))
        expect(readStoredV2()?.items["empty-uuid-item"]?.actor).toMatch(/^tab-[a-z0-9]+-[a-z0-9]+$/)
      } finally {
        emptyView.unmount()
      }

      stubCryptoRandomUUID(() => uuid)
      vi.resetModules()
      const reloadedTab = await import("../useBookmarks")
      const reloadedView = renderHook(() => reloadedTab.useBookmarks())
      try {
        expect(reloadedView.result.current.isBookmarked("empty-uuid-item")).toBe(true)
      } finally {
        reloadedView.unmount()
      }
    })
  })

  it("leaves per-account storage untouched on sign-in when no legacy bookmarks exist", async () => {
    await withBroadcastChannelUnavailable(async () => {
      vi.resetModules()
      const { useAuthStore } = await import("@/stores/useAuthStore")
      useAuthStore.setState({ user: { id: "account-clean" } as User, loading: false })
      const tab = await import("../useBookmarks")
      const { result, unmount } = renderHook(() => tab.useBookmarks())
      try {
        expect(result.current.bookmarkCount).toBe(0)
        expect(localStorage.getItem("news:bookmarks:account-clean")).toBeNull()

        act(() => {
          useAuthStore.setState({ user: { id: "account-second" } as User, loading: false })
        })
        expect(result.current.bookmarkCount).toBe(0)
        expect(localStorage.getItem("news:bookmarks:account-second")).toBeNull()
      } finally {
        unmount()
        useAuthStore.setState({
          user: null,
          loading: true,
          pendingMfa: null,
          authOperation: false,
        })
      }
    })
  })

  it("persists higher clock and higher actor metadata even when bookmarked status is unchanged", async () => {
    await withTrackedBroadcastChannels(async () => {
      vi.resetModules()
      const tab = await import("../useBookmarks")
      const { result, unmount } = renderHook(() => tab.useBookmarks())
      const publisher = new BroadcastChannel(CHANNEL_NAME)
      try {
        act(() => {
          publisher.postMessage({
            type: "bookmark-state",
            id: "clock-meta",
            bookmarked: true,
            clock: 5,
            actor: "actor-a",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "clock-meta",
            bookmarked: true,
            clock: 10,
            actor: "actor-a",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "clock-meta",
            bookmarked: false,
            clock: 7,
            actor: "actor-z",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "actor-meta",
            bookmarked: true,
            clock: 20,
            actor: "actor-a",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "actor-meta",
            bookmarked: true,
            clock: 20,
            actor: "actor-z",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "actor-meta",
            bookmarked: false,
            clock: 20,
            actor: "actor-m",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "meta-done",
            bookmarked: true,
            clock: 21,
            actor: "sentinel",
          })
        })

        await waitFor(() => expect(result.current.isBookmarked("meta-done")).toBe(true))

        expect(result.current.isBookmarked("clock-meta")).toBe(true)
        expect(result.current.isBookmarked("actor-meta")).toBe(true)
        const stored = readStoredV2()
        expect(stored?.items["clock-meta"]).toEqual({
          bookmarked: true,
          clock: 10,
          actor: "actor-a",
        })
        expect(stored?.items["actor-meta"]).toEqual({
          bookmarked: true,
          clock: 20,
          actor: "actor-z",
        })
      } finally {
        publisher.close()
        unmount()
      }
    })
  })

  it("keeps a newer record over a stale operation even when storage cannot hold the newer one", async () => {
    await withTrackedBroadcastChannels(async () => {
      vi.resetModules()
      const tab = await import("../useBookmarks")
      const { result, unmount } = renderHook(() => tab.useBookmarks())
      const publisher = new BroadcastChannel(CHANNEL_NAME)
      const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("The quota has been exceeded", "QuotaExceededError")
      })
      try {
        act(() => {
          publisher.postMessage({
            type: "bookmark-state",
            id: "stale-op",
            bookmarked: true,
            clock: 10,
            actor: "actor-a",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "stale-op",
            bookmarked: false,
            clock: 7,
            actor: "actor-z",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "stale-op-done",
            bookmarked: true,
            clock: 11,
            actor: "sentinel",
          })
        })

        await waitFor(() => expect(result.current.isBookmarked("stale-op-done")).toBe(true))

        expect(result.current.isBookmarked("stale-op")).toBe(true)
      } finally {
        quota.mockRestore()
        publisher.close()
        unmount()
      }
    })
  })

  it("lets a higher actor unbookmark beat a lower actor bookmark at the same clock", async () => {
    await withTrackedBroadcastChannels(async () => {
      vi.resetModules()
      const tab = await import("../useBookmarks")
      const { result, unmount } = renderHook(() => tab.useBookmarks())
      const publisher = new BroadcastChannel(CHANNEL_NAME)
      try {
        act(() => {
          publisher.postMessage({
            type: "bookmark-state",
            id: "low-first",
            bookmarked: true,
            clock: 9,
            actor: "actor-a",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "low-first",
            bookmarked: false,
            clock: 9,
            actor: "actor-z",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "high-first",
            bookmarked: false,
            clock: 9,
            actor: "actor-z",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "high-first",
            bookmarked: true,
            clock: 9,
            actor: "actor-a",
          })
          publisher.postMessage({
            type: "bookmark-state",
            id: "actor-order-done",
            bookmarked: true,
            clock: 10,
            actor: "actor-sentinel",
          })
        })

        await waitFor(() => expect(result.current.isBookmarked("actor-order-done")).toBe(true))
        expect(result.current.isBookmarked("low-first")).toBe(false)
        expect(result.current.isBookmarked("high-first")).toBe(false)
        const stored = readStoredV2()
        expect(stored?.items["low-first"]).toEqual({
          bookmarked: false,
          clock: 9,
          actor: "actor-z",
        })
        expect(stored?.items["high-first"]).toEqual({
          bookmarked: false,
          clock: 9,
          actor: "actor-z",
        })
      } finally {
        publisher.close()
        unmount()
      }
    })
  })

  it("does not rewrite localStorage when toggling at MAX_SAFE_INTEGER with unchanged durable state", async () => {
    await withBroadcastChannelUnavailable(async () => {
      const prettyStored = JSON.stringify(
        {
          version: 2,
          items: {
            saved: { bookmarked: true, clock: Number.MAX_SAFE_INTEGER, actor: "seed" },
          },
        },
        null,
        2
      )
      localStorage.setItem(STORAGE_KEY, prettyStored)
      vi.resetModules()
      const tab = await import("../useBookmarks")
      const { result, unmount } = renderHook(() => tab.useBookmarks())
      try {
        expect(result.current.isBookmarked("saved")).toBe(true)

        act(() => result.current.toggleBookmark("saved"))

        expect(result.current.isBookmarked("saved")).toBe(true)
        expect(localStorage.getItem(STORAGE_KEY)).toBe(prettyStored)
      } finally {
        unmount()
      }
    })
  })

  it("reloads a single subscriber on matching storage key events and ignores unrelated keys", async () => {
    await withBroadcastChannelUnavailable(async () => {
      vi.resetModules()
      const tab = await import("../useBookmarks")
      const { result, unmount } = renderHook(() => tab.useBookmarks())
      try {
        act(() => result.current.toggleBookmark("local-only"))
        expect(result.current.isBookmarked("local-only")).toBe(true)

        localStorage.setItem(STORAGE_KEY, JSON.stringify(["from-other-tab"]))

        act(() => {
          window.dispatchEvent(new StorageEvent("storage", { key: "unrelated:key" }))
        })
        expect(result.current.isBookmarked("local-only")).toBe(true)
        expect(result.current.isBookmarked("from-other-tab")).toBe(false)

        act(() => {
          window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }))
        })
        expect(result.current.isBookmarked("from-other-tab")).toBe(true)
        expect(result.current.isBookmarked("local-only")).toBe(false)
      } finally {
        unmount()
      }
    })
  })

  it("stops applying BroadcastChannel operations after all subscribers unmount", async () => {
    await withTrackedBroadcastChannels(async () => {
      vi.resetModules()
      const tab = await import("../useBookmarks")
      const first = renderHook(() => tab.useBookmarks())
      const second = renderHook(() => tab.useBookmarks())
      first.unmount()
      second.unmount()

      const publisher = new BroadcastChannel(CHANNEL_NAME)
      try {
        publisher.postMessage({
          type: "bookmark-state",
          id: "after-unmount",
          bookmarked: true,
          clock: 50,
          actor: "remote-tab",
        })
        await flushBroadcastChannel(publisher, "unmount-flush-1")
        await flushBroadcastChannel(publisher, "unmount-flush-2")

        expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
        const reopened = renderHook(() => tab.useBookmarks())
        try {
          expect(reopened.result.current.isBookmarked("after-unmount")).toBe(false)
        } finally {
          reopened.unmount()
        }
      } finally {
        publisher.close()
      }
    })
  })

  it("recovers cross-tab sync when useIsBookmarked mounts after an initial channel failure", async () => {
    await withRecoveredBroadcastChannel(async (enableBroadcastChannel) => {
      vi.resetModules()
      const tab = await import("../useBookmarks")
      const first = renderHook(() => tab.useBookmarks())
      try {
        enableBroadcastChannel()
        const second = renderHook(() => tab.useIsBookmarked("recovered-card"))
        const publisher = new BroadcastChannel(CHANNEL_NAME)
        try {
          await act(async () => {
            publisher.postMessage({
              type: "bookmark-state",
              id: "recovered-card",
              bookmarked: true,
              clock: 1,
              actor: "remote-tab",
            })
            await flushBroadcastChannel(publisher, "recover-card-flush-1")
            await flushBroadcastChannel(publisher, "recover-card-flush-2")
          })

          expect(second.result.current).toBe(true)
          expect(first.result.current.isBookmarked("recovered-card")).toBe(true)
        } finally {
          publisher.close()
          second.unmount()
        }
      } finally {
        first.unmount()
      }
    })
  })

  it("recovers cross-tab sync when useBookmarks mounts after an initial channel failure", async () => {
    await withRecoveredBroadcastChannel(async (enableBroadcastChannel) => {
      vi.resetModules()
      const tab = await import("../useBookmarks")
      const first = renderHook(() => tab.useIsBookmarked("initial-card"))
      try {
        enableBroadcastChannel()
        const second = renderHook(() => tab.useBookmarks())
        const publisher = new BroadcastChannel(CHANNEL_NAME)
        try {
          await act(async () => {
            publisher.postMessage({
              type: "bookmark-state",
              id: "recovered-feed",
              bookmarked: true,
              clock: 1,
              actor: "remote-tab",
            })
            await flushBroadcastChannel(publisher, "recover-feed-flush-1")
            await flushBroadcastChannel(publisher, "recover-feed-flush-2")
          })

          expect(second.result.current.isBookmarked("recovered-feed")).toBe(true)
          expect(second.result.current.bookmarkCount).toBe(1)
        } finally {
          publisher.close()
          second.unmount()
        }
      } finally {
        first.unmount()
      }
    })
  })

  it("opens cross-tab sync during initial subscription after a transient first BroadcastChannel failure", async () => {
    await withTransientFirstBroadcastChannelFailure(async () => {
      vi.resetModules()
      const tab = await import("../useBookmarks")
      const { result, unmount } = renderHook(() => tab.useBookmarks())
      const publisher = new BroadcastChannel(CHANNEL_NAME)
      try {
        await act(async () => {
          publisher.postMessage({
            type: "bookmark-state",
            id: "transient-recovery",
            bookmarked: true,
            clock: 1,
            actor: "remote-tab",
          })
          await flushBroadcastChannel(publisher, "transient-recovery-flush-1")
          await flushBroadcastChannel(publisher, "transient-recovery-flush-2")
        })

        expect(result.current.isBookmarked("transient-recovery")).toBe(true)
        expect(result.current.bookmarkCount).toBe(1)
      } finally {
        publisher.close()
        unmount()
      }
    })
  })
})
