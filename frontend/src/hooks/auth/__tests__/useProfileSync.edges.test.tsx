import type { MutableRefObject, PropsWithChildren } from "react"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import api from "@/api/client"
import { createQueryClient, setQueryCacheIdentity } from "@/app/queryClient"
import { fetchCurrentUser, useProfileSync } from "@/hooks/auth/useProfileSync"
import { acceptBrowserSessionGeneration } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"

const mockSigningKey = "e".repeat(32)

const renderProfileSync = () => {
  const queryClient = createQueryClient()
  const signingKeyRef: MutableRefObject<string | null> = { current: mockSigningKey }
  const promiseRef: MutableRefObject<Promise<string | null> | null> = { current: null }
  const updateSessionSigningKey = vi.fn((key: string | null) => {
    signingKeyRef.current = key
  })
  const ensureSessionSigningKey = vi.fn(async () => mockSigningKey)
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const view = renderHook(
    () =>
      useProfileSync(updateSessionSigningKey, signingKeyRef, promiseRef, ensureSessionSigningKey),
    { wrapper }
  )
  return { ...view, queryClient }
}

let savedAuthState: ReturnType<typeof useAuthStore.getState>

beforeEach(() => {
  savedAuthState = useAuthStore.getState()
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  setQueryCacheIdentity(null)
  localStorage.clear()
  sessionStorage.clear()
  acceptBrowserSessionGeneration()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useAuthStore.setState(savedAuthState, true)
  setQueryCacheIdentity(null)
  localStorage.clear()
  sessionStorage.clear()
  acceptBrowserSessionGeneration()
})

describe("useProfileSync edge contracts", () => {
  it.each([
    ["an HTML page", "<!doctype html>Sign in"],
    ["null", null],
  ] as const)("rejects when /users/me answers with %s", async (_label, body) => {
    vi.spyOn(api, "get").mockResolvedValue({ data: body } as never)

    await expect(fetchCurrentUser()).rejects.toThrow(/\S/)
  })

  it("does not republish the leaving account when handleUnauthorized runs with sessionUnknown already false", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ data: testUser } as never)
    const view = renderProfileSync()
    await waitFor(() => {
      expect(view.result.current.user?.id).toBe(testUser.id)
      expect(view.result.current.loading).toBe(false)
      expect(useAuthStore.getState().user?.id).toBe(testUser.id)
      expect(useAuthStore.getState().sessionUnknown).toBe(false)
    })

    const publishedUserIds: Array<string | null> = []
    const unsubscribe = useAuthStore.subscribe((state) => {
      publishedUserIds.push(state.user?.id ?? null)
    })
    try {
      act(() => {
        view.result.current.handleUnauthorized({ broadcast: false, persist: false })
      })

      expect(useAuthStore.getState().user).toBeNull()
      expect(useAuthStore.getState().sessionUnknown).toBe(false)
      expect(publishedUserIds).toEqual([null])
    } finally {
      unsubscribe()
      view.unmount()
      view.queryClient.clear()
    }
  })
})
