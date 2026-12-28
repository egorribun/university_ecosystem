import { QueryClientProvider } from "@tanstack/react-query"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createQueryClient, setQueryCacheIdentity } from "@/app/queryClient"
import { AuthProvider } from "@/contexts/AuthContext"
import { SSR_STUB_USER_ID } from "@/stores/authIdentity"
import { useAuthStore } from "@/stores/useAuthStore"
import { forgetFirstLoad, holdFirstProfile } from "@/tests/firstLoad"
import { testUser } from "@/tests/mocks/handlers"

import { SettingsSecurity } from "../SettingsSecurity"

const passwordSection = () =>
  screen.getByRole("button", {
    name: /^(password|пароль)/i,
  })

describe("SettingsSecurity while the signed-in user is being confirmed", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    setQueryCacheIdentity(null)
  })

  afterEach(() => {
    forgetFirstLoad()
    localStorage.clear()
    sessionStorage.clear()
  })

  it("keeps the opened password section when GET /users/me answers", async () => {
    const answerProfile = holdFirstProfile(testUser)
    const user = userEvent.setup()
    const view = render(
      <QueryClientProvider client={createQueryClient()}>
        <AuthProvider>
          <SettingsSecurity setSnackbar={vi.fn()} openStepUpFor={vi.fn()} />
        </AuthProvider>
      </QueryClientProvider>
    )
    await user.click(passwordSection())
    expect(passwordSection()).toHaveAttribute("aria-expanded", "true")
    // Nothing can be typed before the account is confirmed.
    for (const field of view.container.querySelectorAll("input")) expect(field).toBeDisabled()
    expect(useAuthStore.getState().user?.id).toBe(SSR_STUB_USER_ID)

    await answerProfile()

    expect(passwordSection()).toHaveAttribute("aria-expanded", "true")
  })
})
