import type { PropsWithChildren } from "react"
import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClientProvider } from "@tanstack/react-query"
import { HttpResponse, http } from "msw"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { AuthProvider, useAuth } from "@/contexts/AuthContext"
import { createQueryClient } from "@/app/queryClient"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { server } from "@/tests/mocks/server"

/** The profile channel as another tab of this browser hears it. */
let otherTab: BroadcastChannel
let heard: unknown[]

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  heard = []
  otherTab = new BroadcastChannel("ecosystem.profile.sync")
  otherTab.addEventListener("message", (event: MessageEvent) => heard.push(event.data))
})

afterEach(() => otherTab.close())

const signedIn = async () => {
  const queryClient = createQueryClient()
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>{children}</AuthProvider>
    </QueryClientProvider>
  )
  const view = renderHook(() => useAuth(), { wrapper })
  await waitFor(() => expect(view.result.current.loading).toBe(false), { timeout: 15000 })
  expect(view.result.current.isAuth).toBe(true)
  return {
    result: view.result,
    close: () => {
      view.unmount()
      queryClient.clear()
    },
  }
}

const refuseStepUp = (status: number) =>
  server.use(
    http.post("*/auth/mfa/step-up", () => HttpResponse.json({ detail: "refused" }, { status }))
  )

/** Wait until everything already posted to the channel has been delivered. */
const channelDrained = async () => {
  const marker = new BroadcastChannel("ecosystem.profile.sync")
  marker.postMessage("drained")
  await waitFor(() => expect(heard).toContain("drained"))
  marker.close()
}

describe("step-up after the session has ended", () => {
  it("signs this tab out and tells the other tabs once", { timeout: 20000 }, async () => {
    const { result, close } = await signedIn()
    refuseStepUp(401)

    await act(async () => {
      expect(await result.current.requireMfa()).toBeNull()
    })

    await waitFor(() => expect(result.current.user).toBeNull())
    expect(result.current.isAuth).toBe(false)
    expect(result.current.pendingMfa).toBeNull()
    // An ended session is no chosen sign-out, so login keeps the page to return to.
    expect(useLogoutNoticeStore.getState().signedOut).toBe(false)
    await channelDrained()
    expect(heard.filter((message) => message !== "drained")).toEqual([{ type: "unauthorized" }])

    close()
  })

  it("says why when the session ends while the code is typed", { timeout: 20000 }, async () => {
    const { result, close } = await signedIn()
    server.use(
      http.post("*/auth/mfa/verify", () => HttpResponse.json({ detail: "ended" }, { status: 401 }))
    )

    await act(async () => {
      expect(
        await result.current.submitMfaChallenge({
          method: "totp",
          code: "123456",
          challengeToken: "c".repeat(32),
        })
      ).toBe(false)
    })

    await waitFor(() => expect(result.current.user).toBeNull())
    expect(useLogoutNoticeStore.getState().notice).toBe("session-ended")
    useLogoutNoticeStore.setState({ notice: null })

    close()
  })

  it(
    "keeps the account signed in when the request is only refused",
    { timeout: 20000 },
    async () => {
      const { result, close } = await signedIn()
      refuseStepUp(400)

      await act(async () => {
        await expect(result.current.requireMfa()).rejects.toMatchObject({
          response: { status: 400 },
        })
      })

      expect(result.current.isAuth).toBe(true)
      await channelDrained()
      expect(heard).not.toContainEqual({ type: "unauthorized" })

      close()
    }
  )
})
