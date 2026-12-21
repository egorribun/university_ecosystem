// Behavioral tests for useProfileSessionGuard mount layout timing and cross-account transitions.
import { renderHook } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const authState = vi.hoisted(() => ({
  user: null as { id: string } | null,
  loading: false,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => authState,
}))

import { useProfileSessionGuard } from "../useProfileSessionGuard"
import { rotateBrowserSession } from "@/stores/sessionEpoch"

describe("useProfileSessionGuard — behavioral contracts", () => {
  beforeEach(() => {
    rotateBrowserSession()
    authState.user = { id: "account-a" }
    authState.loading = false
  })

  it("rejects captures taken during mount layout effects before passive lifetime activates", () => {
    let duringLayoutResult: boolean | undefined
    let layoutReceipt: (() => boolean) | undefined

    const { result } = renderHook(() => {
      const capture = useProfileSessionGuard()
      useLayoutEffect(() => {
        const receipt = capture()
        layoutReceipt = receipt
        duringLayoutResult = receipt()
      }, [capture])
      return capture
    })

    expect(duringLayoutResult).toBe(false)
    expect(layoutReceipt?.()).toBe(false)
    expect(result.current()()).toBe(true)
  })

  it("rejects captures during layout effects when the account changes before the previous lifetime cleans up", () => {
    const layoutChecks: boolean[] = []

    const { result, rerender } = renderHook(() => {
      const capture = useProfileSessionGuard()
      useLayoutEffect(() => {
        layoutChecks.push(capture()())
      }, [capture])
      return capture
    })

    expect(layoutChecks).toEqual([false])
    expect(result.current()()).toBe(true)

    authState.user = { id: "account-b" }
    rerender()

    expect(layoutChecks).toEqual([false, false])
    expect(result.current()()).toBe(true)
  })
})
