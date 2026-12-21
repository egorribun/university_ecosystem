import { afterEach, describe, expect, it, vi } from "vitest"

import {
  clearLogoutNotice,
  clearLogoutStateForSignIn,
  markLogoutFailed,
  markLogoutUnconfirmed,
  markOfflineChangesDiscarded,
  markSignedOut,
  setLogoutPending,
  useLogoutNoticeStore,
} from "@/stores/logoutNoticeStore"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"

const signedOut = () => useLogoutNoticeStore.getState().signedOut

describe("chosen sign-out", () => {
  afterEach(() => {
    useAuthStore.setState({ user: null, loading: true, pendingMfa: null, authOperation: false })
    useLogoutNoticeStore.getState().clear()
  })

  it("lasts while the tab stays signed out", () => {
    useAuthStore.setState({ user: testUser })
    markSignedOut()

    useAuthStore.setState({ user: null })
    useAuthStore.setState({ user: null, loading: false, authOperation: true })

    expect(signedOut()).toBe(true)
  })

  it("ends when an account appears in this tab, signed in here or in another tab", () => {
    markSignedOut()

    useAuthStore.setState({ user: testUser })

    expect(signedOut()).toBe(false)
  })

  it("is not undone by profile updates of the account being signed out", () => {
    useAuthStore.setState({ user: testUser })
    markSignedOut()

    useAuthStore.setState({ user: { ...testUser, full_name: "Renamed" } })

    expect(signedOut()).toBe(true)
  })
})

describe("logout feedback state", () => {
  afterEach(() => {
    vi.resetModules()
    clearLogoutStateForSignIn()
    setLogoutPending(false)
  })

  it("starts a fresh page load without any logout feedback", async () => {
    vi.resetModules()
    const { useLogoutNoticeStore: fresh } = await import("@/stores/logoutNoticeStore")

    expect(fresh.getState()).toMatchObject({
      notice: null,
      offlineChangesDiscarded: false,
      signedOut: false,
      pending: false,
      failed: false,
    })
  })

  it("keeps the discarded offline changes notice when the sign-out uncertainty ends", () => {
    markLogoutUnconfirmed()
    markSignedOut()
    markLogoutFailed()
    markOfflineChangesDiscarded()

    clearLogoutNotice()

    expect(useLogoutNoticeStore.getState()).toMatchObject({
      notice: null,
      signedOut: false,
      failed: false,
      offlineChangesDiscarded: true,
    })
  })

  it("leaves nothing of a previous sign-out behind for a new sign-in", () => {
    markLogoutUnconfirmed()
    markSignedOut()
    markLogoutFailed()
    markOfflineChangesDiscarded()
    setLogoutPending(true)

    clearLogoutStateForSignIn()

    expect(useLogoutNoticeStore.getState()).toMatchObject({
      notice: null,
      signedOut: false,
      failed: false,
      offlineChangesDiscarded: false,
      pending: true,
    })
  })
})
