import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import { createQueryClient, persistOptions } from "@/app/queryClient"
import { useAccountLanguage } from "@/pages/settings/hooks/useAccountLanguage"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"

let client: QueryClient
const put = vi.fn()

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  acceptBrowserSessionGeneration()
  useAuthStore.setState({ user: { id: "account-1" } as UserState, loading: false })
  client = createQueryClient()
  put.mockReset().mockResolvedValue({ data: {} })
  vi.spyOn(api, "put").mockImplementation(put)
})

afterEach(async () => {
  cleanup()
  await act(async () => {
    onlineManager.setOnline(true)
  })
  client.clear()
  useAuthStore.setState({ user: null, loading: true })
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("useAccountLanguage contracts", () => {
  it("waits the full 1000ms quiet period after a choice before sending", async () => {
    const { result } = renderHook(() => useAccountLanguage(), { wrapper: createWrapper(client) })

    act(() => {
      result.current("ru")
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(999)
    })
    expect(put).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(put).toHaveBeenCalledExactlyOnceWith(
      "/users/me",
      { notification_language: "ru" },
      { backgroundRequest: true }
    )
  })

  it("resets the quiet timer when another choice arrives before 1000ms elapses", async () => {
    const { result } = renderHook(() => useAccountLanguage(), { wrapper: createWrapper(client) })

    act(() => {
      result.current("ru")
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
    })
    act(() => {
      result.current("en")
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400)
    })
    expect(client.getMutationCache().getAll()).toHaveLength(0)
    expect(put).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
    })
    expect(put).toHaveBeenCalledExactlyOnceWith(
      "/users/me",
      { notification_language: "en" },
      { backgroundRequest: true }
    )
  })

  it("serializes a newer choice behind an in-flight account language save", async () => {
    let resolveFirst!: (value: { data: Record<string, never> }) => void
    put.mockImplementationOnce(
      () =>
        new Promise<{ data: Record<string, never> }>((resolve) => {
          resolveFirst = resolve
        })
    )
    const { result } = renderHook(() => useAccountLanguage(), { wrapper: createWrapper(client) })

    act(() => {
      result.current("ru")
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(put).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenNthCalledWith(
      1,
      "/users/me",
      { notification_language: "ru" },
      { backgroundRequest: true }
    )

    act(() => {
      result.current("en")
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(put).toHaveBeenCalledTimes(1)

    vi.useRealTimers()
    act(() => {
      resolveFirst({ data: {} })
    })
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2))
    expect(put).toHaveBeenNthCalledWith(
      2,
      "/users/me",
      { notification_language: "en" },
      { backgroundRequest: true }
    )
  })

  it("marks queued offline language saves as non-persistent", async () => {
    await act(async () => {
      onlineManager.setOnline(false)
    })
    const { result } = renderHook(() => useAccountLanguage(), { wrapper: createWrapper(client) })

    act(() => {
      result.current("ru")
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    const mutations = client.getMutationCache().getAll()
    expect(mutations).toHaveLength(1)
    expect(persistOptions.dehydrateOptions?.shouldDehydrateMutation?.(mutations[0]!)).toBe(false)
  })
})
