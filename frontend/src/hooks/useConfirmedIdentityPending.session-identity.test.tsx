import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { useConfirmedIdentityPending } from "@/hooks/useConfirmedIdentityPending"
import { rotateBrowserSession } from "@/stores/sessionEpoch"
import type { UserState } from "@/types/Auth"

const auth = vi.hoisted(() => ({ user: null as UserState, loading: false }))
// The observed session identity is the module boundary under test: its verdict on the
// current browser session decides whether an identity may be treated as confirmed.
const observed = vi.hoisted(() => ({ current: true as boolean | null }))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => auth }))
vi.mock("@/hooks/useSessionIdentity", () => ({
  useSessionIdentity: () => [0, null, observed.current],
}))

describe("useConfirmedIdentityPending with the observed session identity", () => {
  beforeEach(() => {
    act(() => rotateBrowserSession())
    auth.user = { id: "user-1" } as UserState
    auth.loading = false
    observed.current = true
  })

  it("confirms an identity while the observed session is current", () => {
    const { result } = renderHook(() => useConfirmedIdentityPending())

    expect(result.current).toBe(false)
  })

  it("keeps an identity pending when the observed session is not current", () => {
    observed.current = false
    const { result, rerender } = renderHook(() => useConfirmedIdentityPending())
    expect(result.current).toBe(true)

    observed.current = true
    rerender()
    expect(result.current).toBe(false)
  })
})
