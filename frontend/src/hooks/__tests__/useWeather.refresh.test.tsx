import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import type { PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useWeather } from "../useWeather"

const queryBoundary = vi.hoisted(() => ({
  refetch: (): Promise<unknown> => Promise.resolve(undefined),
}))

type ReactQueryModule = typeof import("@tanstack/react-query")

// The query library stays real; only the refetch it hands the hook is swapped, so the test can
// give the hook a different refetch on a later render and see which one `refresh` reaches.
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<ReactQueryModule>()
  return {
    ...actual,
    useQuery: (...args: Parameters<typeof actual.useQuery>) => ({
      ...actual.useQuery(...args),
      refetch: queryBoundary.refetch,
    }),
  }
})

describe("useWeather refresh", () => {
  let queryClient: QueryClient

  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )

  beforeEach(() => {
    vi.stubEnv("VITE_LHCI", "true")
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  })

  afterEach(async () => {
    cleanup()
    await queryClient.cancelQueries()
    queryClient.clear()
    vi.unstubAllEnvs()
  })

  it("refreshes through the refetch of the latest render, not the one of the first render", async () => {
    const firstRefetch = vi.fn<() => Promise<unknown>>().mockResolvedValue(undefined)
    const latestRefetch = vi.fn<() => Promise<unknown>>().mockResolvedValue(undefined)
    queryBoundary.refetch = firstRefetch

    const { result, rerender } = renderHook(() => useWeather(), { wrapper })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    queryBoundary.refetch = latestRefetch
    rerender()

    await act(async () => {
      await result.current.refresh()
    })

    expect(latestRefetch).toHaveBeenCalledOnce()
    expect(firstRefetch).not.toHaveBeenCalled()
  })
})
