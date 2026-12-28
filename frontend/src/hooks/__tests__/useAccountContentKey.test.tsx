import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { useAccountContentKey } from "@/hooks/useAccountContentKey"
import { SSR_STUB_USER_ID } from "@/stores/authIdentity"
import {
  acceptBrowserSessionGeneration,
  invalidateSessionEpoch,
  rotateBrowserSession,
} from "@/stores/sessionEpoch"

const auth = vi.hoisted(() => ({ user: null as { id: string } | null, loading: false }))

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ ...auth }) }))

const GENERATION_KEY = "ecosystem.session.generation.v1"

function setup(first: string | null, options?: { perSession?: boolean }) {
  auth.user = first === null ? null : { id: first }
  const hook = renderHook(() => useAccountContentKey(options))
  return {
    key: () => hook.result.current,
    become(id: string | null) {
      auth.user = id === null ? null : { id }
      hook.rerender()
      return hook.result.current
    },
  }
}

describe("useAccountContentKey", () => {
  beforeEach(() => {
    localStorage.clear()
    acceptBrowserSessionGeneration()
    auth.loading = false
  })

  it.each([SSR_STUB_USER_ID, null])(
    "keeps the content when the placeholder %s is confirmed",
    async (placeholder) => {
      for (const perSession of [false, true]) {
        const content = setup(placeholder, { perSession })
        const initial = content.key()
        // Publishing the confirmed account's caches moves the session epoch.
        await act(async () => invalidateSessionEpoch())
        expect(content.become("account-a")).toBe(initial)
      }
    }
  )

  it("keeps the content while authentication is busy with the served account", () => {
    const content = setup("account-a")
    const initial = content.key()

    auth.loading = true
    expect(content.become("account-a")).toBe(initial)
    auth.loading = false
    expect(content.become("account-a")).toBe(initial)
  })

  it.each([
    ["another account", ["account-b"]],
    ["a sign-out", [null]],
    ["a placeholder", [SSR_STUB_USER_ID]],
  ])("starts empty when the served account gives way to %s", (_, steps) => {
    const content = setup("account-a")
    const initial = content.key()
    for (const step of steps) content.become(step)
    expect(content.key()).not.toBe(initial)
  })

  it("starts empty once for a sign-out and the next account", () => {
    const content = setup("account-a")
    const initial = content.key()
    expect(content.become(null)).toBe(initial + 1)
    expect(content.become("account-b")).toBe(initial + 1)
  })

  it("starts empty for a new session of the same account only when asked to", async () => {
    const perSession = setup("account-a", { perSession: true })
    const perAccount = setup("account-a")
    const initial = [perSession.key(), perAccount.key()]

    await act(async () => invalidateSessionEpoch())

    expect(perSession.key()).not.toBe(initial[0])
    expect(perAccount.key()).toBe(initial[1])
  })

  it("starts empty for a new browser session generation when asked to", async () => {
    rotateBrowserSession()
    const content = setup("account-a", { perSession: true })
    const initial = content.key()

    await act(async () => {
      rotateBrowserSession()
    })

    expect(content.key()).not.toBe(initial)
  })

  it("starts empty when another tab takes the browser before the confirmation", async () => {
    rotateBrowserSession()
    const content = setup(SSR_STUB_USER_ID)
    const initial = content.key()

    await act(async () => {
      localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce: "other-tab", hash: null }))
      window.dispatchEvent(new StorageEvent("storage", { key: GENERATION_KEY }))
    })

    expect(content.key()).not.toBe(initial)
  })
})
