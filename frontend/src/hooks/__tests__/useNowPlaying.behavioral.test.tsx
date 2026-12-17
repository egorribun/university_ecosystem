// Behavioral tests for useNowPlaying session fences, SSR behavior, backoff, and visibility.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { AxiosError, AxiosHeaders, type AxiosResponse } from "axios"
import { useLayoutEffect, type PropsWithChildren } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import api from "@/api/client"
import {
  __testing as nowPlayingTesting,
  fetchNowPlaying,
  nowPlayingQueryKey,
  useNowPlaying,
} from "@/hooks/useNowPlaying"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { NowPlaying } from "@/types/spotify"
import type { User } from "@/types/User"

const GENERATION_KEY = "ecosystem.session.generation.v1"
const storageKeyFor = (owner: string) =>
  `spotify:now-playing:last:account:${encodeURIComponent(owner)}`

const makeUser = (id: string): User => ({
  id,
  email: `${id}@example.edu`,
  is_active: true,
})

const makeTrack = (owner: string): NowPlaying => ({
  is_playing: true,
  track_id: `track-${owner}`,
  track_name: `${owner} track`,
  artists: [owner],
  album_name: null,
  album_image_url: null,
  track_url: null,
  duration_ms: 180_000,
  progress_ms: 30_000,
  fetched_at: "2026-08-09T12:00:00.000Z",
})

const okResponse = (data: NowPlaying | null): AxiosResponse<NowPlaying | null> => ({
  status: data === null ? 204 : 200,
  statusText: "OK",
  headers: {},
  config: { headers: new AxiosHeaders() },
  data,
})

const rateLimitError = (retryAfterSeconds: string) => {
  const config = { headers: new AxiosHeaders() }
  return new AxiosError("Too Many Requests", "ERR_BAD_REQUEST", config, undefined, {
    config,
    status: 429,
    statusText: "Too Many Requests",
    headers: { "retry-after": retryAfterSeconds },
    data: {},
  })
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const createWrapper = () => {
  const client = new QueryClient()
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, wrapper }
}

const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  })
}

function SsrProbe({ enabled }: { enabled: boolean }) {
  const query = useNowPlaying(enabled)
  return <span data-enabled={String(query.isEnabled)}>{query.data?.track_name ?? "no-track"}</span>
}

describe("useNowPlaying — behavioral contracts", () => {
  beforeEach(() => {
    vi.useRealTimers()
    localStorage.clear()
    nowPlayingTesting.clearRateLimit()
    setVisibility("visible")
    localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce: "gen-initial", hash: "hash-a" }))
    acceptBrowserSessionGeneration()
    invalidateSessionEpoch()
    useAuthStore.setState({ user: makeUser("account-a"), loading: false })
  })

  afterEach(() => {
    cleanup()
    invalidateSessionEpoch()
    useAuthStore.setState({ user: null, loading: false })
    localStorage.clear()
    nowPlayingTesting.clearRateLimit()
    setVisibility("visible")
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("allows fetchNowPlaying during SSR without a browser window or signed-in store state", async () => {
    useAuthStore.setState({ user: null, loading: true })
    vi.spyOn(api, "get").mockResolvedValueOnce(okResponse(makeTrack("ssr")))

    const browserWindow = window
    vi.stubGlobal("window", undefined)
    try {
      await expect(fetchNowPlaying()).resolves.toMatchObject({
        track_id: "track-ssr",
        track_name: "ssr track",
      })
    } finally {
      vi.stubGlobal("window", browserWindow)
    }
  })

  it("aborts fetchNowPlaying with exact message when confirmed user changes mid-flight without epoch rotation", async () => {
    const pending = deferred<AxiosResponse<NowPlaying | null>>()
    vi.spyOn(api, "get").mockReturnValueOnce(pending.promise)

    const request = fetchNowPlaying()
    const outcome = expect(request).rejects.toMatchObject({
      name: "AbortError",
      message: "Session changed",
    })

    useAuthStore.setState({ user: makeUser("account-b"), loading: false })
    pending.resolve(okResponse(makeTrack("account-a")))

    await outcome
  })

  it("does not retry when the now-playing query rejects with an AbortError", async () => {
    vi.useFakeTimers()
    const get = vi
      .spyOn(api, "get")
      .mockRejectedValue(new DOMException("Session changed", "AbortError"))

    const { wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNowPlaying(true), { wrapper })
    try {
      await act(() => vi.advanceTimersByTimeAsync(5_000))

      expect(result.current.isError).toBe(true)
      expect(get).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
    }
  })

  it("blocks localStorage persistence when the same-tab session epoch changes before passive effects", () => {
    const { client, wrapper } = createWrapper()
    client.setQueryData(nowPlayingQueryKey, makeTrack("account-a"))

    const { unmount } = renderHook(
      () => {
        const query = useNowPlaying(false)
        useLayoutEffect(() => {
          invalidateSessionEpoch()
        }, [])
        return query
      },
      { wrapper }
    )
    try {
      expect(localStorage.getItem(storageKeyFor("account-a"))).toBeNull()
    } finally {
      unmount()
    }
  })

  it("blocks localStorage persistence when browser session generation rotates without changing epoch", () => {
    const { client, wrapper } = createWrapper()
    client.setQueryData(nowPlayingQueryKey, makeTrack("account-a"))

    const { unmount } = renderHook(
      () => {
        const query = useNowPlaying(false)
        useLayoutEffect(() => {
          localStorage.setItem(
            GENERATION_KEY,
            JSON.stringify({ nonce: "gen-successor", hash: "hash-b" })
          )
          acceptBrowserSessionGeneration()
        }, [])
        return query
      },
      { wrapper }
    )
    try {
      expect(localStorage.getItem(storageKeyFor("account-a"))).toBeNull()
    } finally {
      unmount()
    }
  })

  it("keeps the query enabled and exposes hydrated track data during SSR without a window", () => {
    useAuthStore.setState({ user: null, loading: true })
    const { client } = createWrapper()
    client.setQueryData(nowPlayingQueryKey, makeTrack("ssr"))

    const browserWindow = window
    vi.stubGlobal("window", undefined)
    try {
      const html = renderToString(
        <QueryClientProvider client={client}>
          <SsrProbe enabled={true} />
        </QueryClientProvider>
      )
      expect(html).toContain('data-enabled="true"')
      expect(html).toContain("ssr track")
    } finally {
      vi.stubGlobal("window", browserWindow)
    }
  })

  it("hides warm query cache data from a signed-out browser caller", () => {
    useAuthStore.setState({ user: null, loading: false })
    const { client, wrapper } = createWrapper()
    client.setQueryData(nowPlayingQueryKey, makeTrack("leaked"))

    const { result, unmount } = renderHook(() => useNowPlaying(false), { wrapper })
    try {
      expect(result.current.data).toBeNull()
    } finally {
      unmount()
    }
  })

  it("keeps the query disabled and ignores visibility changes while signed out even when enabled is true", () => {
    useAuthStore.setState({ user: null, loading: false })
    const get = vi.spyOn(api, "get").mockResolvedValue(okResponse(makeTrack("unexpected")))

    const { wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNowPlaying(true), { wrapper })
    try {
      expect(result.current.isEnabled).toBe(false)
      expect(result.current.isError).toBe(false)
      expect(result.current.error).toBeNull()
      document.dispatchEvent(new Event("visibilitychange"))
      expect(get).not.toHaveBeenCalled()
    } finally {
      unmount()
    }
  })

  it("aborts imperative refetch with exact message before hitting the API when session epoch expired", async () => {
    const get = vi.spyOn(api, "get").mockResolvedValue(okResponse(makeTrack("account-a")))
    const { wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNowPlaying(true), { wrapper })
    try {
      await waitFor(() => expect(result.current.data?.track_id).toBe("track-account-a"))
      expect(get).toHaveBeenCalledTimes(1)

      invalidateSessionEpoch()
      await act(async () => {
        await result.current.refetch()
      })

      await waitFor(() => expect(result.current.isError).toBe(true))
      expect(result.current.error).toMatchObject({
        name: "AbortError",
        message: "Session changed",
      })
      expect(get).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
    }
  })

  it("ignores visibilitychange refetch when the store identity changes before React re-renders", async () => {
    vi.useFakeTimers()
    const get = vi.spyOn(api, "get").mockResolvedValue(okResponse(makeTrack("account-a")))
    const { wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNowPlaying(true), { wrapper })
    try {
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(result.current.data?.track_id).toBe("track-account-a")
      expect(get).toHaveBeenCalledTimes(1)

      await act(() => vi.advanceTimersByTimeAsync(100))
      act(() => {
        useAuthStore.setState({ user: makeUser("account-b"), loading: false })
        document.dispatchEvent(new Event("visibilitychange"))
      })
      await act(() => vi.advanceTimersByTimeAsync(0))

      expect(get).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
    }
  })

  it("does not overwrite localStorage when an initial poll settles in an error state", async () => {
    const pending = deferred<AxiosResponse<NowPlaying | null>>()
    vi.spyOn(api, "get").mockReturnValueOnce(pending.promise)

    const { wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNowPlaying(true), { wrapper })
    try {
      expect(localStorage.getItem(storageKeyFor("account-a"))).toBe("null")
      localStorage.removeItem(storageKeyFor("account-a"))

      await act(async () => {
        pending.reject(rateLimitError("5"))
        await pending.promise.catch(() => undefined)
      })

      await waitFor(() => expect(result.current.isError).toBe(true))
      expect(localStorage.getItem(storageKeyFor("account-a"))).toBeNull()
    } finally {
      unmount()
    }
  })

  it("refetches immediately on visibilitychange when no rate limit is active", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-09T12:00:00.000Z"))
    const get = vi.spyOn(api, "get").mockResolvedValue(okResponse(makeTrack("account-a")))
    const { wrapper } = createWrapper()
    const { unmount } = renderHook(() => useNowPlaying(true), { wrapper })
    try {
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(get).toHaveBeenCalledTimes(1)

      act(() => {
        document.dispatchEvent(new Event("visibilitychange"))
      })

      expect(get).toHaveBeenCalledTimes(2)
    } finally {
      unmount()
    }
  })

  it("defers visibilitychange refetch until Retry-After expires and then resumes", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-09T12:00:00.000Z"))
    const get = vi.spyOn(api, "get").mockResolvedValue(okResponse(makeTrack("account-a")))
    const { wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNowPlaying(true), { wrapper })
    try {
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(get).toHaveBeenCalledTimes(1)

      get.mockRejectedValueOnce(rateLimitError("2"))
      await act(async () => {
        await result.current.refetch()
      })
      expect(get).toHaveBeenCalledTimes(2)

      act(() => {
        document.dispatchEvent(new Event("visibilitychange"))
      })
      expect(get).toHaveBeenCalledTimes(2)

      await act(() => vi.advanceTimersByTimeAsync(2_249))
      expect(get).toHaveBeenCalledTimes(2)

      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(get).toHaveBeenCalledTimes(3)
    } finally {
      unmount()
    }
  })

  it("replaces an existing backoff resume timer when visibilitychange fires repeatedly", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-09T12:00:00.000Z"))
    const get = vi.spyOn(api, "get").mockResolvedValue(okResponse(makeTrack("account-a")))
    const resumed = deferred<AxiosResponse<NowPlaying | null>>()
    const { wrapper } = createWrapper()
    const { result, unmount } = renderHook(() => useNowPlaying(true), { wrapper })
    try {
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(get).toHaveBeenCalledTimes(1)

      get.mockRejectedValueOnce(rateLimitError("2"))
      await act(async () => {
        await result.current.refetch()
      })
      expect(get).toHaveBeenCalledTimes(2)

      get.mockReturnValue(resumed.promise)

      act(() => {
        document.dispatchEvent(new Event("visibilitychange"))
      })
      await act(() => vi.advanceTimersByTimeAsync(1_000))

      act(() => {
        document.dispatchEvent(new Event("visibilitychange"))
      })
      await act(() => vi.advanceTimersByTimeAsync(1_250))

      expect(get).toHaveBeenCalledTimes(3)
    } finally {
      resumed.resolve(okResponse(makeTrack("account-a")))
      unmount()
    }
  })

  it("cancels a pending backoff resume timer when the hook becomes disabled", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-09T12:00:00.000Z"))
    const get = vi.spyOn(api, "get").mockResolvedValue(okResponse(makeTrack("account-a")))
    const { wrapper } = createWrapper()
    const { result, rerender, unmount } = renderHook(({ enabled }) => useNowPlaying(enabled), {
      wrapper,
      initialProps: { enabled: true },
    })
    try {
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(get).toHaveBeenCalledTimes(1)

      get.mockRejectedValueOnce(rateLimitError("2"))
      await act(async () => {
        await result.current.refetch()
      })
      expect(get).toHaveBeenCalledTimes(2)

      act(() => {
        document.dispatchEvent(new Event("visibilitychange"))
      })

      rerender({ enabled: false })

      await act(() => vi.advanceTimersByTimeAsync(3_000))
      expect(get).toHaveBeenCalledTimes(2)
    } finally {
      unmount()
    }
  })

  it("removes the visibilitychange listener when the hook disables", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-09T12:00:00.000Z"))
    const get = vi.spyOn(api, "get").mockResolvedValue(okResponse(makeTrack("account-a")))
    const { wrapper } = createWrapper()
    const { rerender, unmount } = renderHook(({ enabled }) => useNowPlaying(enabled), {
      wrapper,
      initialProps: { enabled: true },
    })
    try {
      await act(() => vi.advanceTimersByTimeAsync(0))
      expect(get).toHaveBeenCalledTimes(1)

      rerender({ enabled: false })
      await act(() => vi.advanceTimersByTimeAsync(100))

      act(() => {
        document.dispatchEvent(new Event("visibilitychange"))
      })
      await act(() => vi.advanceTimersByTimeAsync(0))

      expect(get).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
    }
  })
})
