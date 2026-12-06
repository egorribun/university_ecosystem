import { afterEach, describe, expect, it } from "vitest"

import { useRegistrationNoticeStore } from "@/stores/registrationNoticeStore"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"

const REGISTERED = "new.student@example.com"

const notice = () => useRegistrationNoticeStore.getState().email

describe("registration notice", () => {
  afterEach(() => {
    useAuthStore.setState({ user: null, loading: true, pendingMfa: null, authOperation: false })
    useRegistrationNoticeStore.getState().clear()
  })

  it("keeps the registered address in memory until it is cleared", () => {
    useRegistrationNoticeStore.getState().remember(REGISTERED)
    expect(notice()).toBe(REGISTERED)

    useRegistrationNoticeStore.getState().clear()
    expect(notice()).toBeNull()
  })

  it("ends when an account signs in", () => {
    useRegistrationNoticeStore.getState().remember(REGISTERED)

    useAuthStore.setState({ user: testUser })

    expect(notice()).toBeNull()
  })

  it("ends when the account signs out", () => {
    useAuthStore.setState({ user: testUser })
    useRegistrationNoticeStore.getState().remember(REGISTERED)

    useAuthStore.setState({ user: null })

    expect(notice()).toBeNull()
  })

  it("ends when another account replaces the current one", () => {
    useAuthStore.setState({ user: testUser })
    useRegistrationNoticeStore.getState().remember(REGISTERED)

    useAuthStore.setState({ user: { ...testUser, id: "another-account" } })

    expect(notice()).toBeNull()
  })

  it("outlasts auth updates that leave the account alone", () => {
    useRegistrationNoticeStore.getState().remember(REGISTERED)

    useAuthStore.setState({ loading: false, authOperation: true })
    useAuthStore.setState({ user: null })

    expect(notice()).toBe(REGISTERED)
  })
})
