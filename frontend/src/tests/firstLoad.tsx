import { act, waitFor } from "@testing-library/react"
import { http, HttpResponse } from "msw"
import { expect } from "vitest"

import { useAuthStore } from "@/stores/useAuthStore"
import type { User } from "@/types/Auth"

import { server } from "./mocks/server"

type SsrGetter = { __ssrAuthGetter__?: () => unknown }

/**
 * A full load of a signed-in page: the server marks the visitor as signed in
 * with a role only, and `GET /users/me` answers when the test says so.
 */
export function holdFirstProfile(profile: User) {
  ;(globalThis as SsrGetter).__ssrAuthGetter__ = () => ({
    isAuth: true,
    user: { role: profile.role },
    loading: false,
  })
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  server.use(
    http.get("*/users/me", async () => {
      await gate
      return HttpResponse.json(profile)
    })
  )
  return async function answerProfile() {
    await act(async () => release())
    await waitFor(() => expect(useAuthStore.getState().user?.id).toBe(profile.id))
  }
}

export function forgetFirstLoad() {
  delete (globalThis as SsrGetter).__ssrAuthGetter__
}
