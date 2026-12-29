import { QueryClientProvider } from "@tanstack/react-query"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { http, HttpResponse } from "msw"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createQueryClient, setQueryCacheIdentity } from "@/app/queryClient"
import { AuthProvider } from "@/contexts/AuthContext"
import { LanguageProvider } from "@/contexts/LanguageContext"
import { SSR_STUB_USER_ID } from "@/stores/authIdentity"
import { useAuthStore } from "@/stores/useAuthStore"
import { forgetFirstLoad, holdFirstProfile } from "@/tests/firstLoad"
import { testUser } from "@/tests/mocks/handlers"
import { server } from "@/tests/mocks/server"

vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}))

import StoriesAdmin from "../StoriesAdmin"

describe("StoriesAdmin while the signed-in user is being confirmed", () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    setQueryCacheIdentity(null)
    server.use(http.get("*/stories/all", () => HttpResponse.json([])))
  })

  afterEach(() => {
    forgetFirstLoad()
    localStorage.clear()
    sessionStorage.clear()
  })

  it("keeps the story being typed when GET /users/me answers", async () => {
    const answerProfile = holdFirstProfile({ ...testUser, role: "admin" })
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={createQueryClient()}>
        <LanguageProvider>
          <AuthProvider>
            <StoriesAdmin />
          </AuthProvider>
        </LanguageProvider>
      </QueryClientProvider>
    )
    const [title] = await screen.findAllByRole("textbox")
    await user.type(title!, "Typed before the answer")
    expect(useAuthStore.getState().user?.id).toBe(SSR_STUB_USER_ID)

    await answerProfile()

    expect(screen.getAllByRole("textbox")[0]).toHaveValue("Typed before the answer")
  })
})
