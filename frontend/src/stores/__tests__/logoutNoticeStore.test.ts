import { afterEach, describe, expect, it } from "vitest"

import { markSignedOut, useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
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
