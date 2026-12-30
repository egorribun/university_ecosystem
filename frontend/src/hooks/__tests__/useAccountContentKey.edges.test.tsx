import { act, renderHook } from "@testing-library/react"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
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

function Probe() {
  const key = useAccountContentKey()
  return <output>{key}</output>
}

describe("useAccountContentKey edge transitions", () => {
  beforeEach(() => {
    localStorage.clear()
    acceptBrowserSessionGeneration()
    auth.user = null
    auth.loading = false
  })

  it("keeps the content key when hydrating an already confirmed account", () => {
    auth.user = { id: "account-a" }
    const container = document.createElement("div")
    container.innerHTML = renderToString(<Probe />)
    document.body.appendChild(container)
    let root: Root | undefined
    try {
      act(() => {
        root = hydrateRoot(container, <Probe />)
      })
      expect(container.textContent).toBe("0")
    } finally {
      act(() => {
        root?.unmount()
      })
      container.remove()
    }
  })

  it("keeps the key while ownership stays lost or recovers, then retires on loss", async () => {
    rotateBrowserSession()
    localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce: "other-tab", hash: null }))
    auth.user = { id: SSR_STUB_USER_ID }

    const { result } = renderHook(() => useAccountContentKey({ perSession: true }))
    const initial = result.current

    await act(async () => invalidateSessionEpoch())
    expect(result.current).toBe(initial)

    await act(async () => acceptBrowserSessionGeneration())
    expect(result.current).toBe(initial)

    await act(async () => {
      localStorage.setItem(GENERATION_KEY, JSON.stringify({ nonce: "third-tab", hash: null }))
      window.dispatchEvent(new StorageEvent("storage", { key: GENERATION_KEY }))
    })
    expect(result.current).toBe(initial + 1)
  })
})
