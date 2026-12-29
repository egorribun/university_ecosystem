import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@testing-library/react"
import { AxiosHeaders } from "axios"
import { I18nextProvider } from "react-i18next"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import * as logger from "@/app/logger"
import { createI18nInstance } from "@/i18n/config"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"
import { useMapEvents } from "./useMapEvents"

type AdapterResult = {
  status: number
  data: unknown
}

const authenticatedUser: User = {
  id: "user-1",
  email: "student@example.edu",
  is_active: true,
}

const mockGet = vi.fn<() => Promise<AdapterResult>>()

function createWrapper(client: QueryClient) {
  const i18n = createI18nInstance()
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
      </QueryClientProvider>
    )
  }
}

let originalAdapter: typeof api.defaults.adapter
let client: QueryClient

beforeEach(() => {
  originalAdapter = api.defaults.adapter
  mockGet.mockReset()
  api.defaults.adapter = async (config) => {
    const response = await mockGet()
    return {
      status: response.status,
      statusText: "OK",
      headers: new AxiosHeaders(),
      config,
      data: response.data,
    }
  }
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  })
  act(() => {
    useAuthStore.setState({
      user: authenticatedUser,
      loading: false,
      pendingMfa: null,
      authOperation: false,
      sessionUnknown: false,
    })
  })
})

afterEach(() => {
  api.defaults.adapter = originalAdapter
  mockGet.mockReset()
  client.clear()
  act(() => {
    useAuthStore.setState({
      user: null,
      loading: true,
      pendingMfa: null,
      authOperation: false,
      sessionUnknown: false,
    })
  })
  vi.restoreAllMocks()
})

describe("useMapEvents — error logging", () => {
  it("logs each query error once across load, refetch, recovery, and next page", async () => {
    const logErrorSpy = vi.spyOn(logger, "logError").mockImplementation(() => {})
    const firstError = new Error("initial events failure")
    const secondError = new Error("refetch events failure")
    const pageError = new Error("next page events failure")

    mockGet.mockRejectedValueOnce(firstError)

    const { result, unmount } = renderHook(() => useMapEvents(), {
      wrapper: createWrapper(client),
      reactStrictMode: true,
    })

    try {
      await waitFor(() => expect(result.current.isError).toBe(true))
      await waitFor(() => expect(logErrorSpy).toHaveBeenCalledTimes(1))
      expect(logErrorSpy).toHaveBeenNthCalledWith(1, "[map:events]", firstError)

      mockGet.mockRejectedValueOnce(secondError)
      act(() => {
        result.current.refetch()
      })

      await waitFor(() => expect(logErrorSpy).toHaveBeenCalledTimes(2))
      expect(logErrorSpy).toHaveBeenNthCalledWith(2, "[map:events]", secondError)

      mockGet.mockResolvedValueOnce({
        status: 200,
        data: {
          items: [],
          total: 1,
          limit: 50,
          cursor: null,
          next_cursor: "cursor-2",
          has_more: true,
        },
      })
      act(() => {
        result.current.refetch()
      })

      await waitFor(() => {
        expect(result.current.isError).toBe(false)
        expect(result.current.hasMoreEvents).toBe(true)
      })

      mockGet.mockRejectedValueOnce(pageError)
      act(() => {
        result.current.loadMoreEvents()
      })

      await waitFor(() => expect(result.current.isFetchNextPageError).toBe(true))
      await waitFor(() => expect(logErrorSpy).toHaveBeenCalledTimes(3))
      expect(logErrorSpy).toHaveBeenNthCalledWith(3, "[map:events]", pageError)
    } finally {
      unmount()
    }
  })

  it("logs a cached query error once on mount under StrictMode", async () => {
    const logErrorSpy = vi.spyOn(logger, "logError").mockImplementation(() => {})
    const cachedError = new Error("cached events failure")
    const cachedClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, retryOnMount: false },
      },
    })

    try {
      mockGet.mockRejectedValueOnce(cachedError)
      const first = renderHook(() => useMapEvents(), {
        wrapper: createWrapper(cachedClient),
        reactStrictMode: true,
      })

      try {
        await waitFor(() => expect(first.result.current.isError).toBe(true))
        await waitFor(() => expect(logErrorSpy).toHaveBeenCalledTimes(1))
      } finally {
        first.unmount()
      }

      logErrorSpy.mockClear()
      const callsBeforeRemount = mockGet.mock.calls.length

      const second = renderHook(() => useMapEvents(), {
        wrapper: createWrapper(cachedClient),
        reactStrictMode: true,
      })

      try {
        expect(second.result.current.isError).toBe(true)
        expect(mockGet).toHaveBeenCalledTimes(callsBeforeRemount)
        expect(logErrorSpy).toHaveBeenCalledTimes(1)
        expect(logErrorSpy).toHaveBeenNthCalledWith(1, "[map:events]", cachedError)
      } finally {
        second.unmount()
      }
    } finally {
      cachedClient.clear()
    }
  })
})
