// Behavioral tests for useConfirmedIdentityPending session confirmation and snapshot consistency.
import { useLayoutEffect } from "react"
import { act, render, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useConfirmedIdentityPending } from "@/hooks/useConfirmedIdentityPending"
import {
  ENCRYPTED_CACHE_PLACEHOLDER_USER_ID,
  LHCI_USER_ID_PREFIX,
  SSR_STUB_USER_ID,
} from "@/stores/authIdentity"
import { acceptBrowserSessionGeneration, invalidateSessionEpoch } from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/User"

const GENERATION_KEY = "ecosystem.session.generation.v1"

const makeUser = (id: string): User => ({
  id,
  email: `${id}@campus.example`,
  is_active: true,
  role: "student",
})

function PendingProbe({ onCommit }: { onCommit: (pending: boolean) => void }) {
  const pending = useConfirmedIdentityPending()
  useLayoutEffect(() => {
    onCommit(pending)
  }, [onCommit, pending])
  return <output aria-label="identity-pending">{String(pending)}</output>
}

describe("useConfirmedIdentityPending", () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.localStorage.setItem(
      GENERATION_KEY,
      JSON.stringify({ nonce: "session-gen-1", hash: "session-hash-1" })
    )
    acceptBrowserSessionGeneration()
    invalidateSessionEpoch()
    useAuthStore.setState({ user: makeUser("confirmed-user-1"), loading: false })
  })

  afterEach(() => {
    act(() => {
      useAuthStore.setState({ user: null, loading: true })
    })
    vi.restoreAllMocks()
  })

  it("returns false once a real user is confirmed in the current browser session", () => {
    const { result } = renderHook(() => useConfirmedIdentityPending())
    expect(result.current).toBe(false)
  })

  it("returns true while auth is loading, signed out, or populated with placeholder identities", () => {
    const { result, rerender } = renderHook(() => useConfirmedIdentityPending())

    act(() => {
      useAuthStore.setState({ user: makeUser("confirmed-user-1"), loading: true })
    })
    expect(result.current).toBe(true)

    act(() => {
      useAuthStore.setState({ user: null, loading: false })
    })
    expect(result.current).toBe(true)

    for (const placeholderId of [
      SSR_STUB_USER_ID,
      ENCRYPTED_CACHE_PLACEHOLDER_USER_ID,
      `${LHCI_USER_ID_PREFIX}audit`,
    ]) {
      act(() => {
        useAuthStore.setState({ user: makeUser(placeholderId), loading: false })
      })
      rerender()
      expect(result.current).toBe(true)
    }
  })

  it("returns true when another tab rotates the browser session generation", async () => {
    const { result } = renderHook(() => useConfirmedIdentityPending())
    expect(result.current).toBe(false)

    await act(async () => {
      const rotated = JSON.stringify({ nonce: "session-gen-2", hash: null })
      window.localStorage.setItem(GENERATION_KEY, rotated)
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: GENERATION_KEY,
          newValue: rotated,
          storageArea: window.localStorage,
        })
      )
    })

    expect(result.current).toBe(true)
  })

  it("keeps identity pending on a render whose session snapshot was non-current even if storage recovers immediately", () => {
    const originalGetItem = window.Storage.prototype.getItem
    let generationReads = 0
    vi.spyOn(window.Storage.prototype, "getItem").mockImplementation(function (
      this: Storage,
      key: string
    ) {
      if (key === GENERATION_KEY) {
        generationReads += 1
        if (generationReads <= 2) {
          return JSON.stringify({ nonce: "stale-other-tab", hash: null })
        }
      }
      return originalGetItem.call(this, key)
    })

    const observed: boolean[] = []
    render(<PendingProbe onCommit={(value) => observed.push(value)} />)

    expect(observed.length).toBeGreaterThanOrEqual(2)
    expect(observed[0]).toBe(true)
    expect(observed[observed.length - 1]).toBe(false)
  })
})
